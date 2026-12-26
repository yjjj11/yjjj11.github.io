/// <reference types="astro/client" />

// 项目里的第一处 *.d.ts。它做的一件事是给 Astro.locals.admin 一个类型。
//
// 为什么值得单独建个文件：Astro.locals 是个没有任何约束的 bag，中间件写什么、
// 页面读什么，编译器一概不管。拼错一个字母（locals.isAdmin）不会报错，
// 只会**静默地永远拿到 undefined**——于是「编辑按钮时有时无」这种最难查的 bug 就来了。
declare namespace App {
	interface Locals {
		/** 当前请求的登录态；未登录为 null。由 src/middleware.ts 写入。 */
		admin: { name: string } | null;
	}
}
