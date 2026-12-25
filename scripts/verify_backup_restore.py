#!/usr/bin/env python3
"""Strict isolated backup/restore drill for persistent-volume trees.

The drill never touches real production data. It builds a synthetic source
tree containing unusual paths, permissions, ownership (when run as root),
symlinks and hard links, archives it with gzip-compressed tar, inspects the
archive entries for duplicates/traversal, restores into an isolated directory
and compares path, type, mode, uid, gid, file size, SHA-256 and hard-link
grouping for every entry. Directory st_size is intentionally not compared
because it is filesystem-dependent and not restorable content.
"""

import argparse
import hashlib
import json
import os
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile


def sha256_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def write_file(path, data, mode):
    with open(path, "wb") as handle:
        handle.write(data)
    os.chmod(path, mode)


def build_synthetic_tree(root):
    os.makedirs(root, mode=0o700, exist_ok=True)
    names = [
        "plain.txt",
        "space name.txt",
        "quote's\"double.txt",
        "unicode-测试-文件.bin",
        "line\nbreak.txt",
        "tab\tname.txt",
        "-dash-leading.txt",
        "deep/a/b/c/leaf.dat",
        ".hidden",
    ]
    payloads = [
        b"",
        b"a",
        b"binary\x00\x01\x02\xff" * 17,
        bytes(range(256)) * 4096,  # 1 MiB
    ]
    for index, name in enumerate(names):
        path = os.path.join(root, name)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        write_file(path, payloads[index % len(payloads)], 0o600 if index % 2 else 0o644)
    executable = os.path.join(root, "bin", "tool.sh")
    os.makedirs(os.path.dirname(executable), exist_ok=True)
    write_file(executable, b"#!/bin/sh\nexit 0\n", 0o755)
    os.chmod(os.path.join(root, "bin"), 0o750)
    os.chmod(os.path.join(root, "deep"), 0o700)

    symlink = os.path.join(root, "link-to-leaf")
    os.symlink("deep/a/b/c/leaf.dat", symlink)

    hard_a = os.path.join(root, "hardlink-a.dat")
    hard_b = os.path.join(root, "deep", "hardlink-b.dat")
    write_file(hard_a, b"hard-linked-content" * 128, 0o640)
    os.link(hard_a, hard_b)

    if os.geteuid() == 0:
        for relative, uid, gid in [
            ("plain.txt", 1234, 2345),
            ("deep/a", 1000, 1000),
            ("bin", 0, 0),
        ]:
            os.chown(os.path.join(root, relative), uid, gid)
        os.chown(symlink, 4321, 5432, follow_symlinks=False)


def snapshot(root):
    root_bytes = os.fsencode(root)
    entries = {}
    hardlink_groups = {}
    stack = [b""]
    while stack:
        relative = stack.pop()
        directory = os.path.join(root_bytes, relative) if relative else root_bytes
        with os.scandir(directory) as iterator:
            children = list(iterator)
        for entry in children:
            child = os.path.join(relative, entry.name) if relative else entry.name
            full = os.path.join(root_bytes, child)
            info = os.lstat(full)
            mode = stat.S_IMODE(info.st_mode)
            kind = "other"
            extra = {}
            if stat.S_ISDIR(info.st_mode):
                kind = "dir"
                stack.append(child)
            elif stat.S_ISREG(info.st_mode):
                kind = "file"
                extra["size"] = info.st_size
                extra["sha256"] = sha256_file(full)
                hardlink_groups.setdefault((info.st_dev, info.st_ino), set()).add(child)
            elif stat.S_ISLNK(info.st_mode):
                kind = "symlink"
                extra["target"] = os.readlink(full)
            entries[child] = {
                "type": kind,
                "mode": mode,
                "uid": info.st_uid,
                "gid": info.st_gid,
                **extra,
            }

    groups = sorted(sorted(group) for group in hardlink_groups.values() if len(group) > 1)
    return entries, groups


def archive_entries(archive_path):
    entries = {}
    duplicates = []
    unsafe = []
    with tarfile.open(archive_path, "r:gz") as archive:
        for member in archive.getmembers():
            name = member.name
            while name.startswith("./"):
                name = name[2:]
            normalized = name.rstrip("/") if name not in ("", ".") else "."
            if normalized in ("", "."):
                continue
            parts = normalized.split("/")
            if normalized.startswith("/") or any(part in ("", ".", "..") for part in parts):
                unsafe.append(member.name)
                continue
            if normalized in entries:
                duplicates.append(member.name)
                continue
            entries[normalized] = member.type
    return entries, duplicates, unsafe


def tar_version():
    completed = subprocess.run(["tar", "--version"], check=True, capture_output=True, text=True)
    return completed.stdout + completed.stderr


def run_drill(workdir, keep):
    temp = None
    if workdir:
        os.makedirs(workdir, mode=0o700, exist_ok=False)
        base = workdir
    else:
        temp = tempfile.mkdtemp(prefix="seewx-backup-restore-drill-")
        base = temp
    source = os.path.join(base, "source")
    restore = os.path.join(base, "restore")
    archive_dir = os.path.join(base, "archive")
    archive = os.path.join(archive_dir, "volume.tar.gz")
    for directory in (source, restore, archive_dir):
        os.makedirs(directory, mode=0o700)

    build_synthetic_tree(source)
    source_entries, source_groups = snapshot(source)
    gnu_tar = "GNU tar" in tar_version()
    owner_flags = ["--numeric-owner"] if gnu_tar else []

    create = subprocess.run(
        ["tar", *owner_flags, "-czf", archive, "-C", source, "."],
        capture_output=True,
        text=True,
    )
    if create.returncode != 0:
        raise RuntimeError("tar create failed: " + create.stderr.strip())

    archive_sha = sha256_file(archive)
    gzip_test = subprocess.run(["gzip", "-t", archive], capture_output=True, text=True)
    if gzip_test.returncode != 0:
        raise RuntimeError("gzip integrity check failed: " + gzip_test.stderr.strip())

    members, duplicates, unsafe = archive_entries(archive)
    if duplicates:
        raise RuntimeError(f"archive contains duplicate entries: {len(duplicates)}")
    if unsafe:
        raise RuntimeError(f"archive contains unsafe entries: {len(unsafe)}")

    extract = subprocess.run(
        ["tar", *owner_flags, "-x", "-p", "-z", "-f", archive, "-C", restore],
        capture_output=True,
        text=True,
    )
    if extract.returncode != 0:
        raise RuntimeError("tar extract failed: " + extract.stderr.strip())

    restored_entries, restored_groups = snapshot(restore)
    if source_entries != restored_entries:
        missing = sorted(set(source_entries) - set(restored_entries))
        extra = sorted(set(restored_entries) - set(source_entries))
        changed = sorted(
            key
            for key in set(source_entries) & set(restored_entries)
            if source_entries[key] != restored_entries[key]
        )
        raise RuntimeError(
            f"restore mismatch: missing={len(missing)} extra={len(extra)} changed={len(changed)}"
        )
    if source_groups != restored_groups:
        raise RuntimeError("hard-link grouping differs after restore")
    if len(members) != len(source_entries):
        raise RuntimeError(
            f"archive member count {len(members)} does not match source entries {len(source_entries)}"
        )

    summary = {
        "status": "PASS",
        "entries": len(source_entries),
        "files": sum(1 for entry in source_entries.values() if entry["type"] == "file"),
        "directories": sum(1 for entry in source_entries.values() if entry["type"] == "dir"),
        "symlinks": sum(1 for entry in source_entries.values() if entry["type"] == "symlink"),
        "hardlinkGroups": len(source_groups),
        "duplicates": len(duplicates),
        "unsafeEntries": len(unsafe),
        "archiveBytes": os.path.getsize(archive),
        "archiveSha256": archive_sha,
        "gnuTar": gnu_tar,
        "ownershipChecked": os.geteuid() == 0,
    }
    if keep:
        summary["workdir"] = base
    elif temp:
        shutil.rmtree(temp)
    return summary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--workdir", help="new isolated directory to keep drill artifacts in")
    parser.add_argument("--keep", action="store_true", help="keep temporary drill artifacts")
    args = parser.parse_args()
    try:
        summary = run_drill(args.workdir, args.keep)
    except Exception as error:
        print(json.dumps({"status": "FAIL", "error": str(error)}, ensure_ascii=False))
        return 1
    print(json.dumps(summary, ensure_ascii=False, sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
