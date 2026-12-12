// 主进程路径展示归一：把当前平台分隔符转成 POSIX 斜杠。
// 4 个模块此前各定义一份同义实现；集中后行为不变（POSIX 上 sep 即 '/'，返回原串）。
import { sep } from 'node:path'

export function toPosixPath(value: string): string {
  return value.split(sep).join('/')
}
