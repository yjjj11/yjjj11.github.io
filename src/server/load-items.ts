import { loadContentIndex } from './content-index';

type Section = 'blog' | 'projects' | 'solutions' | 'notes';

/**
 * 列表页 / 首页统一的数据入口。**永远走磁盘索引**，不再经过内容层。
 *
 * 以前这里是一个二选一：公网构建走 getCollection（有 Zod 校验、是权威来源），
 * 编辑构建（CONTENT_EDIT=1）走磁盘索引（绕开构建期快照，能看到刚新建的文件）。
 * 两套构建合并之后这个分支没有意义了——**每个页面都是按请求渲染的**，
 * 而内容层是构建期固化的快照：服务端跑起来之后 getCollection() 读到的还是
 * 构建那一刻的数据，刚新建的文件根本不在里面，列表页不会多一行。
 * 所以磁盘索引从「编辑时的特例」变成了唯一正确的那条路。
 *
 * ⚠️ 代价，别忘：**运行时的列表数据不再经过 Zod**。畸形内容文件在构建时仍然会被
 * Zod 拦下来（`astro build` 会失败），但服务端跑起来之后，一个手工改坏的 frontmatter
 * 不会再报错——content-index.ts 的 normalize() 会给它兜底默认值。
 * 对「改坏了自己马上看得见」这个使用方式来说，这个取舍是对的。
 *
 * 注意动态 import 没了：以前它配合 `__CONTENT_EDIT__` 那个构建期字面量做死代码消除，
 * 让 node:fs 那套扫描代码不进静态产物。现在没有静态产物了，所有页面都在同一个
 * SSR 进程里，静态 import 更直白。
 */
export async function loadItems(collection: Section): Promise<any[]> {
	return loadContentIndex(collection);
}
