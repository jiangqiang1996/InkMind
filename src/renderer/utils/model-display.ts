// 模型 ID 的展示归一化（设置页供应商卡片单一实现）。
//
// 完整模型引用恒为 `<providerId>:<modelId>`，解析端（dsh-runtime parseModelRef、
// renderer session-model splitSessionModelRef、image-service resolveImageModelRef）一律按
// **首个冒号**切分 provider 与 model。因此模型段本身可以含冒号——网关模型名常见形态
// 如 `commandcode/recursive/flint-v1.0:free`（OpenCode 一类网关）。
//
// 展示时要把 provider 前缀剥掉，但判据不能是「以 `<providerId>:` 开头就算命中」：
// 模型段以 `providerId` 同名开头时（provider 叫 `p`、模型叫 `p:x:free`）会剥过头。
// 唯一可靠的判据是剥掉后**不得为空**——真正的完整引用形如 `p:p:x:free`，剥一层仍有内容；
// 而 `p:` 这种半截形态剥完为空，必须原样返回让上层报「请输入模型 ID」。
//
// 提交方向不提供逆函数：`p:x:free` 既可读作「provider p 的模型 x:free」又可读作
// 「provider p 的展示形态 p:x:free」，语义不可判定。设置页的提交路径按
// 「展示形态 + 当前 provider.id」直接拼接（ProviderCard.handleSubmitModel），不受此歧义影响。

/** 展示用归一化：剥离一层 `<providerId>:` 前缀；剥完为空则原样返回。
 *  纯函数（无组件依赖），供 ProviderCard 与单测共用。 */
export function displayModelId(providerId: string, id: string): string {
  const prefix = `${providerId}:`
  if (!id.startsWith(prefix)) return id
  const bare = id.slice(prefix.length)
  return bare ? bare : id
}
