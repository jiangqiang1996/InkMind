; 覆盖安装版本门控（仅安装版 NSIS；免安装版 portable/zip 覆盖目录不做版本校验）。
; 规则：已装版本 > 安装包版本 → 拒绝（禁止低版本覆盖高版本）；相等或更低 → 放行覆盖安装。
; ${UNINSTALL_APP_KEY} / ${VERSION} 由 electron-builder NSIS 模板注入；
; SHCTX 随 perMachine:false 解析到 HKCU（与卸载登记同根）。
; WordFunc 的 VersionCompare 为点分数值比较（预发布后缀被忽略，数据侧代际比较兜底）。
!include WordFunc.nsh

!macro customInit
  ReadRegStr $R0 SHCTX "${UNINSTALL_APP_KEY}" "DisplayVersion"
  ${If} $R0 != ""
    ${VersionCompare} "$R0" "${VERSION}" $R1
    ${If} $R1 == "1"
      MessageBox MB_ICONSTOP|MB_OK "检测到已安装更高版本（$R0），本安装包版本为 ${VERSION}，禁止降级覆盖安装。$\r$\n如需降级，请先在「应用和功能」中卸载当前版本。"
      Quit
    ${EndIf}
  ${EndIf}
!macroend
