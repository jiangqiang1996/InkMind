// 文案模板占位符替换的单一实现。
// 函数形式替换：值含 $&/$'/$1 等序列时不被解释为替换模式（replaceAll 直接传字符串值会把
// 用户输入里的这些序列当替换模式展开，造成注入式错文案）。
export function replacePlaceholder(template: string, placeholder: string, value: string): string {
  return template.replaceAll(placeholder, () => value)
}
