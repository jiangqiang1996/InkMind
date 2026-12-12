# 发行签名与公证配置

`build-and-release` 工作流会在推送 `main`、推送 `v*` Tag 或手动触发时，为 Windows / Linux / macOS 构建安装版与便携版，并在三平台全部成功后发布 GitHub Release。

签名通过 GitHub Actions 加密 Secrets 注入，证书文件**不进入仓库**。未配置对应 Secrets 时构建仍会成功，但会在日志中给出 `::warning::`，产物保持未签名。

> Windows 证书需向受信任 CA 申请，macOS 证书需通过 Apple Developer Program 创建；这两类证书无法由仓库生成。本文档说明取得证书或免费签名资格后如何接入 CI。

## 一、零成本路线：SignPath Foundation（Windows 免费）

[SignPath Foundation](https://signpath.org/) 为符合条件的开源项目提供免费的 OV 级代码签名：

- 证书签发给 **SignPath Foundation**，Windows 用户看到的发布者为 `SignPath Foundation`，不显示个人或公司名；
- 私钥存放在 SignPath 的 HSM，提供 GitHub Actions 集成；
- 不需要购买证书，也不需要自建签名服务器。

申请条件（以官方最新条款为准）：

- 使用 OSI 批准的开源许可证（本项目为 AGPL-3.0），源码在公开仓库；
- 项目处于活跃维护状态，并且**已经以待签名形态发布过**（有公开下载页 / Release）；
- 不包含专有组件或商业双许可的闭源组件（第三方依赖遵循各自许可证）；
- 所有参与发布的人员启用多因素认证；
- README / 下载页包含代码签名策略；
- 每次签名请求由维护者人工审批。

申请步骤：

1. 先让 `.github/workflows/release-on-main.yml` 跑出一版 Release。SignPath 要求项目已有公开下载历史，未签名版本也可以作为第一版发布记录。
2. 确认仓库 README 已包含“代码签名与分发”章节（本仓库已添加，包含 SignPath 要求的签名策略与署名）。
3. 打开 <https://signpath.org/>，点击 Apply，提交 GitHub 仓库地址、Releases 下载页和项目说明。
4. 审核通过后，在 SignPath 创建 project / signing policy / artifact configuration，把 API Token 放入 GitHub Secrets，并在工作流接入 `signpath/github-action-submit-signing-request`。

在获批并接入前，Windows 产物保持未签名，但工作流仍会自动打包和发布。

## 二、付费路线：Windows 自有证书（PFX）

如果以后需要显示自己的公司名，或 SignPath 申请未通过，可购买 OV/EV 代码签名证书。需要一张 **Code Signing Certificate**（OV 或 EV）。CA/B Forum 新规下，部分新签发的 OV/EV 证书只提供硬件令牌或云端 HSM，无法导出 PFX；本工作流当前使用 PFX 方式，若证书只能云端签名，需要改用 Azure Trusted Signing、SSL.com eSigner、DigiCert KeyLocker、SignPath 等云签名服务并调整构建步骤。

### 1. 需要配置的 Secrets

在仓库 `Settings → Secrets and variables → Actions → New repository secret` 中创建：

| Secret | 平台 | 必填 | 说明 |
| --- | --- | --- | --- |
| `WIN_CSC_LINK` | Windows | 付费路线必填 | PFX 证书的 base64 单行文本 |
| `WIN_CSC_KEY_PASSWORD` | Windows | 付费路线必填 | PFX 导出密码 |
| `MAC_CSC_LINK` | macOS | 正式分发必填 | Developer ID Application 证书 P12 的 base64 单行文本 |
| `MAC_CSC_KEY_PASSWORD` | macOS | 正式分发必填 | P12 导出密码 |
| `APPLE_ID` | macOS | 公证必填 | Apple 账号邮箱 |
| `APPLE_APP_SPECIFIC_PASSWORD` | macOS | 公证必填 | Apple ID 专用密码（`xxxx-xxxx-xxxx-xxxx`） |
| `APPLE_TEAM_ID` | macOS | 公证必填 | Apple Developer Team ID（10 位） |

Linux 的 deb / AppImage 不做平台级代码签名；Release 会额外生成 `SHA256SUMS.txt` 供下载后校验。

### 2. 导出 PFX

在签发证书的机器上导出包含私钥的 `.pfx`，设置导出密码。

### 3. 转成单行 base64

Windows PowerShell：

```powershell
[Convert]::ToBase64String([IO.File]::ReadAllBytes("C:\path\to\codesign.pfx")) | Set-Clipboard
```

macOS / Linux：

```bash
base64 -w 0 codesign.pfx
# macOS 使用：base64 -i codesign.pfx | tr -d '\n'
```

把结果粘贴到 `WIN_CSC_LINK`，导出密码写入 `WIN_CSC_KEY_PASSWORD`。

### 4. 工作流校验

配置后，构建完成会执行 `Verify Windows signatures`，用 `Get-AuthenticodeSignature` 检查 `dist/*.exe`，任意一个不是 `Valid` 即失败。

本地复核：

```powershell
Get-AuthenticodeSignature .\InkMind-Setup-1.0.0-x64.exe | Format-List Status, SignerCertificate
```

> SmartScreen 信誉需要随签名发行量逐步积累；签名保证显示发布者身份并避免“未知发布者”，但不承诺立即消除所有 SmartScreen 提示。

## 三、macOS 签名与公证（无免费方案）

需要加入 Apple Developer Program，并创建 **Developer ID Application** 证书（不是 `Apple Development`，也不是 Mac App Distribution）。这是目前让 macOS 用户双击直接打开的唯一受信任路线，没有开源免费替代。

### 1. 准备证书

在 Apple Developer 后台创建 `Developer ID Application` 证书，导入钥匙串后导出 `.p12`（必须包含私钥），设置导出密码。

Team ID 在 Apple Developer 账号的 Membership 页面查看。

### 2. 生成 Apple ID 专用密码

在 [appleid.apple.com](https://appleid.apple.com) 的“登录与安全”中生成 App 专用密码，写入 `APPLE_APP_SPECIFIC_PASSWORD`。

### 3. 转成单行 base64

macOS：

```bash
base64 -i developer-id.p12 | tr -d '\n' | pbcopy
```

Windows PowerShell：

```powershell
[Convert]::ToBase64String([IO.File]::ReadAllBytes("C:\path\to\developer-id.p12")) | Set-Clipboard
```

写入 `MAC_CSC_LINK`，P12 密码写入 `MAC_CSC_KEY_PASSWORD`。

### 4. 工作流行为

- electron-builder 自动把 P12 导入临时钥匙串，使用 `Developer ID Application` 签名；
- 配置齐全时，electron-builder 调用 `notarytool` 提交公证，并由 `@electron/notarize` 自动 staple 公证票据；
- `Verify macOS signatures` 会对每个 `.app` 执行：
  - `codesign --verify --deep --strict`
  - `spctl --assess --type execute`
  - `xcrun stapler validate`
- 只有 `MAC_CSC_LINK` 而缺少公证凭据时，会签名但不公证，并在日志中告警；这种产物无法通过 Gatekeeper 正式分发。

本地复核：

```bash
codesign --verify --deep --strict --verbose=2 "/Applications/墨灵.app"
spctl --assess --type execute --verbose=4 "/Applications/墨灵.app"
xcrun stapler validate "/Applications/墨灵.app"
```

> 公证需要访问 Apple 服务，x64 + arm64 两套产物会分别提交，构建时间可能明显增加；工作流已预留 90 分钟。

## 四、Release 产物与校验

三平台构建成功后，Release 会包含：

- Windows：`InkMind-Setup-*.exe`、`InkMind-Portable-*.exe`、`InkMind-*-win-*.zip`
- macOS：`InkMind-*-mac-*.dmg`、`InkMind-*-mac-*.zip`
- Linux：`InkMind-*-linux-*.deb`、`InkMind-*-linux-*.AppImage`、`InkMind-*-linux-*.zip`
- `SHA256SUMS.txt`

下载后校验：

```bash
sha256sum -c SHA256SUMS.txt
```

## 五、安全与维护

- 私钥、P12、PFX、P8 一律只放 GitHub Secrets，禁止提交到仓库；`.gitignore` 已覆盖常见私钥与密钥库后缀。
- 建议限制仓库 Secrets 的可见范围，并定期轮换证书与专用密码。
- 证书到期前更新 Secrets；证书过期后 `Get-AuthenticodeSignature` / `codesign` 校验会直接阻断发布。
- 如果需要用 App Store Connect API Key 代替 Apple ID 专用密码，可扩展工作流的 macOS 环境变量（`APPLE_API_KEY`、`APPLE_API_KEY_ID`、`APPLE_API_ISSUER`），当前实现使用 Apple ID 方式。
