package pkg

type PackageProfile struct {
	IsEncrypted      bool   `json:"isEncrypted"`
	IsStandardWxapkg bool   `json:"isStandardWxapkg"`
	IsWeChat4xLike   bool   `json:"isWeChat4xLike"`
	IsSubPackage     bool   `json:"isSubPackage"`
	IsGamePackage    bool   `json:"isGamePackage"`
	HasAppConfigJSON bool   `json:"hasAppConfigJSON"`
	HasAppServiceJS  bool   `json:"hasAppServiceJS"`
	HasGameJS        bool   `json:"hasGameJS"`
	HasWorkersJS     bool   `json:"hasWorkersJS"`
	HasPageFrameHTML bool   `json:"hasPageFrameHTML"`
	HasPageFrameJS   bool   `json:"hasPageFrameJS"`
	HasAppWxssJS     bool   `json:"hasAppWxssJS"`
	IndexFileCount   int    `json:"indexFileCount"`
	SuspectedVariant string `json:"suspectedVariant"`
}

func (p PackageProfile) SupportsNativeRecovery() bool {
	return p.HasAppConfigJSON || p.HasAppServiceJS || p.HasPageFrameHTML || p.HasPageFrameJS || p.HasAppWxssJS
}

// SupportsFallbackRecovery mirrors the runtime entry files that the bundled
// wxappUnpacker requires before it can split a package. A package without
// app-service.js or game.js is treated by that engine as an independent
// subpackage that needs the main package runtime.
func (p PackageProfile) SupportsFallbackRecovery() bool {
	return p.HasAppServiceJS || p.HasGameJS
}
