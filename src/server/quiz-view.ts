import path from 'node:path';
import { CONTENT_DIR } from './content-index';
import type { QuizRow } from './quiz-db';

// 两个路由（next / answer）都要用的一点点「怎么引用一道题」。
// 刻意单独放一个文件，而不是让 answer.ts 去 import next.ts 里的导出——
// 路由文件互相 import 会让下一个人以为那里有什么讲究，其实没有。

/**
 * 一道题出自哪篇笔记，以及回链。
 *
 * anchor 可能为 null（同步时题数和渲染出的 h3 对不上，见 quiz-extract.ts），
 * 那时退化成不带锚点、只跳笔记首页——链接仍然可用，只是不精确。
 *
 * **手工导入的题没有出处**，url 为 null（note_title 这时是导入时填的分组名，
 * 拿它拼出来的 /notes/... 是个死链）。前端必须判 null 并把那一行整段藏掉——
 * 直接 `a.href = null` 会变成字面量 "null" 这个相对地址，点过去是 404。
 */
export const sourceOf = (row: QuizRow) => ({
	id: row.note_id,
	title: row.note_title,
	url:
		row.origin === 'manual'
			? null
			: `/notes/${row.note_id}/${row.anchor ? `#${row.anchor}` : ''}`,
});

/**
 * 笔记的绝对路径，只用来给 markdown 渲染器一个「文档身份」——
 * 决定相对链接/图片按哪个目录解析。传的是和笔记页同一个路径，渲染结果才逐字节一致。
 *
 * note_id 是 readdir 出来的文件名主干（不是请求里的任意字符串），笔记也都是 .md，
 * 所以这里能直接拼，不存在拿用户输入拼路径的问题。
 *
 * 手工导入的题（note_id 是分组名）会拼出一个不存在的路径，这是**预期内的**：
 * 渲染器只拿它当解析基准，不会去读这个文件，所以答案照样渲染得出来。
 * 代价是答案里的相对链接/图片指不到地方——手工题没有笔记可挂靠，没法避免。
 */
export const noteAbs = (noteId: string) => path.join(CONTENT_DIR, 'notes', `${noteId}.md`);
