import { getCollection } from 'astro:content';

type Section = 'blog' | 'projects' | 'solutions' | 'notes';

/**
 * 列表页 / 首页统一的数据入口。
 *
 * 编辑构建（CONTENT_EDIT=1）里这些页面改成了按请求渲染，而内容层是**构建期固化**的快照，
 * 服务端跑起来之后 getCollection() 读到的还是构建那一刻的数据——刚新建的文件根本不在里面，
 * 列表页不会多一行。所以编辑构建里绕开内容层，直接扫磁盘（见 content-index.ts）。
 *
 * 其余构建照旧走内容层：那里有 Zod 校验，是权威来源，不该为了本机编辑把它换掉。
 *
 * 动态 import 在分支里是刻意的。静态构建里那个编辑开关常量会被替换成字面量 false，
 * 整个分支连同这个 import 一起被静态消除，所以 node:fs 那套代码不会进静态产物。
 * 这条要靠 grep 产物来验证，别想当然。
 */
export async function loadItems(collection: Section): Promise<any[]> {
	if (__CONTENT_EDIT__) {
		const { loadContentIndex } = await import('./content-index');
		return loadContentIndex(collection);
	}
	return getCollection(collection);
}
