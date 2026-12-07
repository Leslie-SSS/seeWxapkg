package report

import (
	"sort"

	"github.com/keepbuild/seewxapkg/internal/domain/task"
)

type ReportDefinition struct {
	Name        string
	Filename    string
	ResponseKey string
	LinkPath    string
	Visibility  ReportVisibility
}

type ReportVisibility string

const (
	ReportAlways     ReportVisibility = "always"
	ReportDecompile  ReportVisibility = "decompile"
	ReportFormatting ReportVisibility = "formatting"
)

var reportDefinitions = []ReportDefinition{
	{Name: "recovery-report", Filename: "recovery-report.json", ResponseKey: "recovery", Visibility: ReportAlways},
	{Name: "manifest-recovery-report", Filename: "manifest-recovery-report.json", ResponseKey: "manifest", LinkPath: "manifest-recovery-report", Visibility: ReportAlways},
	{Name: "js-recovery-report", Filename: "js-recovery-report.json", ResponseKey: "js", LinkPath: "js-recovery-report", Visibility: ReportDecompile},
	{Name: "wxml-recovery-report", Filename: "wxml-recovery-report.json", ResponseKey: "wxml", LinkPath: "wxml-recovery-report", Visibility: ReportDecompile},
	{Name: "wxss-recovery-report", Filename: "wxss-recovery-report.json", ResponseKey: "wxss", LinkPath: "wxss-recovery-report", Visibility: ReportDecompile},
	{Name: "format-report", Filename: "format-report.json", ResponseKey: "format", LinkPath: "format-report", Visibility: ReportFormatting},
	{Name: "zip-manifest", Filename: "zip-manifest.json", ResponseKey: "zipManifest", LinkPath: "zip-manifest", Visibility: ReportAlways},
	{Name: "package-profile", Filename: "package-profile.json", Visibility: ReportAlways},
}

func ReportsFor(options task.RequestedOptions) map[string]string {
	reports := make(map[string]string)
	for _, definition := range reportDefinitions {
		if definition.available(options) {
			reports[definition.Name] = definition.Filename
		}
	}
	return reports
}

func AllReports() map[string]string {
	reports := make(map[string]string, len(reportDefinitions))
	for _, definition := range reportDefinitions {
		reports[definition.Name] = definition.Filename
	}
	return reports
}

func AvailableLinks(reportURL string, options task.RequestedOptions) map[string]string {
	links := make(map[string]string)
	if reportURL == "" {
		return links
	}
	for _, definition := range reportDefinitions {
		if definition.ResponseKey == "" || !definition.available(options) {
			continue
		}
		if definition.LinkPath == "" {
			links[definition.ResponseKey] = reportURL
			continue
		}
		links[definition.ResponseKey] = reportURL + "?name=" + definition.LinkPath
	}
	return links
}

func (d ReportDefinition) available(options task.RequestedOptions) bool {
	return d.Visibility == ReportAlways ||
		(d.Visibility == ReportDecompile && options.Decompile) ||
		(d.Visibility == ReportFormatting && options.Beautify)
}

func ReportNames() []string {
	names := make([]string, 0, len(reportDefinitions))
	for _, definition := range reportDefinitions {
		names = append(names, definition.Name)
	}
	sort.Strings(names)
	return names
}
