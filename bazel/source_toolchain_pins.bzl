"""Pinned upstream Go 1.27.4 archives (Linux ZIP verified via Go's checksum database)."""

SOURCE_TOOLCHAIN_PINS = {
    "go": {
        "aarch64-apple-darwin": {
            "sha256": "91a44a2b8a716600ad94a4f143e156116620db8828086a6e3602291be9bd0bb4",
            "url": "https://go.dev/dl/go1.27.4.darwin-arm64.tar.gz",
        },
        "x86_64-apple-darwin": {
            "sha256": "2b799377704ef12db39bd254995d5c348c9cc8d86562ca817724390e56c38f43",
            "url": "https://go.dev/dl/go1.27.4.darwin-amd64.tar.gz",
        },
        "x86_64-unknown-linux-gnu": {
            "sha256": "7ecd542f86ccbbb5017de33ac529872bc48c71f4edb658d63a18d2206f482b9b",
            "strip_prefix": "golang.org/toolchain@v0.0.1-go1.27.4.linux-amd64",
            "url": "https://proxy.golang.org/golang.org/toolchain/@v/v0.0.1-go1.27.4.linux-amd64.zip",
        },
    },
}
