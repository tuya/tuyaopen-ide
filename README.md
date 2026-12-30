# TuyaOpen CLI

[Latest release](https://github.com/tuya/tuyaopen-ide/releases/tag/global) · [Gitee mirror](https://gitee.com/tuya-open/tuyaopen-ide/releases/tag/global) · [Report an issue](https://github.com/tuya/tuyaopen-ide/issues)

Install or upgrade the CLI for TuyaOpen projects with the command for your system. The installer selects the matching runtime and checks its SHA-256 digest.

| System | Architecture | Shell |
| --- | --- | --- |
| Windows | x64 | PowerShell |
| Linux and WSL | x64 | Linux shell |
| macOS | Intel x64 or Apple silicon arm64 | Native Terminal |

### Windows

```powershell
irm https://github.com/tuya/tuyaopen-ide/releases/download/global/install.ps1 | iex
```

Open a new terminal after installation.

### Linux, WSL and macOS

For WSL, run both commands inside your Linux distribution.

```sh
curl -fsSL https://github.com/tuya/tuyaopen-ide/releases/download/global/install.sh | sh
export PATH="$HOME/.tuya-emb/bin:$PATH"
```

Add the export line to your shell profile to use the CLI in new terminals.

### Verify and upgrade

```sh
tuyaopen-cli --version
```

The **[global release](https://github.com/tuya/tuyaopen-ide/releases/tag/global)** shows the current version. Rerun the installation command to upgrade the CLI and runtime together. Each release replaces the previous downloads at the same URLs. You can continue using a verified local installation. If your version is no longer available and the local files are damaged, rerun the latest installer.

### Development tools

- Panel builds require Node.js 22 or later with npm on your PATH.
- Some third-party library downloads require PlatformIO Core. For releases with Core support, install it in the default environment or activate its Python virtual environment before launching the CLI. Refresh the library search if the registry checksum does not match.
- If GitHub downloads are unavailable, follow the installation instructions on the Gitee mirror.
