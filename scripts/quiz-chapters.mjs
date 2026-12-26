#!/usr/bin/env node
// 给题库分章节：一次性回填 + **这份分类的存档**。
//
// 为什么是一个脚本，而不是手敲几条 UPDATE：
//   1. 88 道题的分类得留一份可读、可 diff、可重跑的东西。章节**不是笔记派生**的
//      （理由见 quiz-db.ts 文件头）：库里那一列就是唯一的一份，data/ 丢了的话，
//      重跑这个脚本就能把分类恢复回来；
//   2. 它同时回答「新题怎么办」：映射里没有的题会被明确列出来，提醒它现在还是「未分类」；
//   3. **章节是按学科分的**：加了操作系统这种新学科，往下面的
//      CHAPTERS_BY_SUBJECT 里加一行、再往 MAP 里加它的题就行。
//      运行期（刷题页那三个下拉）不用动——章节下拉是拿库里的 facets 现算的。
//
// 幂等：按**题干原文**匹配（题干在库里全局唯一，脚本开头自己验一遍），
// 命中就 UPDATE，没命中就报出来。跑一百遍和跑一遍一样。
//
// 用法：
//   node scripts/quiz-chapters.mjs                 # 写 data/quiz.db
//   DATA_DIR=/tmp/xxx node scripts/quiz-chapters.mjs   # 写到别处（测试用）
//
// ⚠️ 它直接改**线上那份** data/quiz.db —— 这个仓库里唯一活得过重发布的位置。
// 只有 `UPDATE ... SET chapter` 一条语句：不碰答案、不碰计数、不碰 origin。

import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DATA_DIR = process.env.DATA_DIR
	? path.resolve(process.env.DATA_DIR)
	: path.join(ROOT, 'data');
const DB_FILE = path.join(DATA_DIR, 'quiz.db');

// 机组六章的口径（用户给的课程划分）。值就是左侧下拉里显示的字符串。
// 带「第N章」前缀是有意的：overview() 的 facets 就靠这个前缀排课程顺序
// （按「第N章」里的**数字**排，所以第10章不会插到第2章前面），
// 代码里不必另立一张顺序表。
const CH2 = '第2章 数据表示和运算';
const CH3 = '第3章 存储系统';
const CH4 = '第4章 指令系统';
const CH5 = '第5章 中央处理器';
const CH6 = '第6章 总线';
const CH7 = '第7章 IO';
const CHAPTERS = [CH2, CH3, CH4, CH5, CH6, CH7];

// ——— 学科 → 它自己的章节 ———
//
// ⚠️ **一个学科一套，别把两个学科的章节摊平成一个大数组。** 章节不是笔记派生的
// （理由见 quiz-db.ts 文件头）：每个学科分自己的。摊平了的话，MAP 里把一道
// 操作系统的题分到机组的章，这个脚本就拦不住了。
//
// 加操作系统时要做的事：往下面这张表里**加一行**，章节名按课程顺序写；
// 再去 MAP 里加题目。运行期不用改任何东西——刷题页那个章节下拉是拿
// overview() 的 facets 现算的、而且是**按学科**列的（学科 → 章节），
// 这张表只是本脚本自己的「认得的章节」白名单，用来拦手滑打错字。
const CHAPTERS_BY_SUBJECT = {
	计算机组成原理: CHAPTERS,
};
// 每个学科都有的那一档：还没分章的题都在这儿（questions.chapter 的列默认值）
const UNSORTED = '未分类';
const KNOWN = [...new Set(Object.values(CHAPTERS_BY_SUBJECT).flat()), UNSORTED];

// 题干 → 章节。
//
// 分章口径是**按内容、不按笔记小节**：运算与数据表示→2；存储器、cache、虚拟存储、
// 磁盘/SSD→3；指令格式、操作码、寻址、过程调用→4；数据通路、控制器、微程序、流水线、
// 多处理器→5；总线→6；中断、IO 接口、DMA、外设→7（用户定过：中断那一批全归第7章）。
//
// 下面几道属于「归哪章都能说两句」的，定了就别反复改（真要改，改这一行再跑一次）：
//   机器字长…哪些部件的位宽与它一致      → 2（字长首先是数据表示的宽度）
//   C 语言结构体内存对齐的要求            → 2（数据的存储与排列）
//   依据对程序员的可见性对各类寄存器分类   → 5（CPU 里的寄存器）
//   单总线/单周期专用数据通路、数据通路的定义 → 5（笔记放在「指令系统」小节下，按课程算第5章）
//   磁盘读取一个数据的完整过程            → 3（外存算存储系统）
//   磁盘设备可以直接和 cpu 进行数据交换么  → 7（问的是设备与 CPU 之间的**通路**）
//   总线周期和存储周期一样么              → 6
//   共享存储的多处理器 cache 一致性…      → 5（多处理器/多核算第5章）
const MAP = {
	// 第2章 数据表示和运算（14 题）
	'溢出判断的三种方式': CH2,
	'移位的两种方式': CH2,
	'补码、移码、反码与类型转换的常见考点': CH2,
	'C 语言结构体内存对齐的要求': CH2,
	'int 转 float 会丢失精度吗？double 转 float 呢？': CH2,
	'有符号数和无符号数的乘法运算过程': CH2,
	'有符号数和无符号数的除法运算过程': CH2,
	'有符号数和无符号数的减法运算过程和溢出判断': CH2,
	'浮点数加法的具体过程（阶码用移码）': CH2,
	'浮点数加法过程中符号是怎么决定的？': CH2,
	'机器字长的含义，以及哪些部件的位宽与它一致': CH2,
	'所有十进制小数都可以用二进制表示么？': CH2,
	'只要有符号的定点机器数就都是用补码表示的么？': CH2,
	'double（int）不会丢精度，double（int+int）会不会丢精度？': CH2,

	// 第3章 存储系统（23 题）
	'按存储介质、存取方式、可更改性和保存性列出分类': CH3,
	'交叉编址的优势，以及轮流启动的应用场景': CH3,
	'存储器的两层结构分别解决什么问题？数据调度由谁执行？': CH3,
	'存取时间、存取周期、存储周期': CH3,
	'SRAM 和 DRAM 的区别': CH3,
	'虚拟存储和 cache 的异同': CH3,
	'字扩展和多模块编址之间的关系': CH3,
	'为什么需要行缓冲器？有什么作用？': CH3,
	'主存读取一个数据的具体流程': CH3,
	'磁盘读取一个数据的完整过程': CH3,
	'为什么固态硬盘的写比读花费的时间更多？有什么减少磨损的策略？': CH3,
	'虚拟存储系统中同时有 TLB 和 cache 时，访问一个数据的流程': CH3,
	'系统的主存都由DRAM组成么？': CH3,
	'DRAM的刷新是否会和CPU访问发生冲突？': CH3,
	'EPROM是什么，存取方式如何？': CH3,
	'存储器中同时启动的方式支持突发传输么？': CH3,
	'MAR的地址线大小和主存接入存储芯片的总容量有关系么？': CH3,
	'cache的功能全部由硬件组成么？': CH3,
	'cache和主存统一编址么？': CH3,
	'主存块越大，cache的命中率就越高么？': CH3,
	'所有程序都可以访问页表么？': CH3,
	'MMU地址转换过程中可以检测到cache缺失么？': CH3,
	'若告诉你页大小和块大小，给你一个虚拟地址你可以判断出其在组相联的cache中的哪一组么？': CH3,

	// 第4章 指令系统（9 题）
	'10 种寻址方式的优缺点和访存次数': CH4,
	'JMP 和 CALL 的区别': CH4,
	'基址寄存器和变址寄存器的区别': CH4,
	'为什么变长的短操作码指令被频繁使用？': CH4,
	'从汇编的角度说说过程调用中发生的事': CH4,
	'操作码的两点要求': CH4,
	'若指令实际有效位数23位，但是机器按字节编址，则指令最少要多少位？': CH4,
	'PC内部可以存指令条数或者指令地址，若给定了字长和按字节编址，那么PC最少位数如何确定？': CH4,
	'指令和计算数据都以二进制形式存储，机器如何区分？': CH4,

	// 第5章 中央处理器（17 题）
	'依据对程序员的可见性对各类寄存器分类': CH5,
	'水平微指令的三种表示方法各自的优缺点': CH5,
	'硬布线和微程序控制器的区别': CH5,
	'多周期控制器和流水线 CPU 的指令执行流程与区别': CH5,
	'共享存储的多处理器 cache 一致性与单核 cache 一致性的区别': CH5,
	'超标量和多核的区别': CH5,
	'指令流水线的结构冒险与硬布线中的部件专用': CH5,
	'以 rd、rs 寄存器中两个数相加为例，单总线数据通路指令周期的完整过程': CH5,
	'单周期专用数据通路的特点': CH5,
	'数据通路的定义，异常时间检测的硬件是数据通路的一部分吗？': CH5,
	'下条微指令地址如何确定？': CH5,
	'从微程序角度讲讲取指和执指的全过程': CH5,
	'流水段各段的控制信息从哪里来？不同段流水段寄存器的位数一样吗？': CH5,
	'单周期CPU中完成一次ALU运算的时间等于一次时钟周期么？': CH5,
	'在一条指令的执行过程中，单周期数据通路和多周期数据通路中的每个部件都可以使用多次么？': CH5,
	'超标量，超流水线，超长指令字三种技术中哪一种支持动态预测和乱序执行': CH5,
	'单周期cpu的控制器比多周期cpu的控制器更加简单这句话对么？': CH5,

	// 第6章 总线（7 题）
	'四种总线定时方式各自的优缺点': CH6,
	'三种总线结构的优缺点': CH6,
	'总线工作频率和总线时钟频率有什么区别？对最大带宽计算有什么影响？': CH6,
	'系统总线和 IO 总线的区别': CH6,
	'总线最大传输速率和平均传输速率计算有什么区别？': CH6,
	'PCH管高速设备，PCI管低俗设备对么？南北桥结构中显卡与北桥相连的线叫什么': CH6,
	'总线周期和存储周期一样么': CH6,

	// 第7章 IO（18 题）
	'CPU 响应中断的三个条件': CH7,
	'IO 接口中包含中断请求触发器吗？有什么作用？': CH7,
	'主程序运行过程中断触发器置 0 有什么作用？': CH7,
	'过程调用的开头结尾处理与中断的开头结尾处理': CH7,
	'处理优先级和响应优先级的区别': CH7,
	'DMA 方式和中断方式的区别': CH7,
	'异常和中断的硬件接管流程': CH7,
	'从 IO 接口角度看 CPU 发出一个 IO 打印请求的全部流程': CH7,
	'外设准备好数据时 DMA 传送的完整流程': CH7,
	'磁盘设备可以直接和cpu进行数据交换么？': CH7,
	'磁盘驱动器是IO接口么？': CH7,
	'IO控制接口（逻辑）和外设之间可以交换中断请求信息么？': CH7,
	'中断屏蔽在主程序运行期间有效么？': CH7,
	'DMA请求再什么时候检测？': CH7,
	'DMA方式中的DMA请求是干什么的？由谁发出 ？DMA请求触发器有什么用': CH7,
	'单重中断的中断处理程序和嵌套中断有什么不一样么？': CH7,
	'cpu只有在检测到中断请求信号之后才会进入中断响应周期对么？': CH7,
	'中断隐指令是否是在中断响应阶段完成的？': CH7,
};

// ————————————————————————————————————————————————————————————————

const db = new DatabaseSync(DB_FILE);
db.exec('PRAGMA busy_timeout = 3000');

// 列可能还没建（服务还没跑过第一次请求，或者 data/ 是刚恢复出来的）——自己补上。
// 语句和 quiz-db.ts 的 migrate() 一字不差；那边已经跑过的话，这里就是空操作。
const cols = new Set(db.prepare('PRAGMA table_info(questions)').all().map((c) => c.name));
if (!cols.has('chapter')) {
	db.exec("ALTER TABLE questions ADD COLUMN chapter TEXT NOT NULL DEFAULT '未分类'");
	console.log('已给 questions 补上 chapter 列');
}

for (const c of new Set(Object.values(MAP))) {
	if (!KNOWN.includes(c)) {
		console.error(`✗ 映射里出现了不认识的章节：${c}`);
		console.error(`  认得的只有：${KNOWN.join(' / ')}`);
		console.error('  新学科（比如操作系统）就把它加进 CHAPTERS_BY_SUBJECT；否则多半是打错字了。');
		process.exit(1);
	}
}

const rows = db.prepare('SELECT id, question, chapter FROM questions').all();

// 题干是这张映射的键，「全局唯一」这个前提先验一遍：真出现重复，就会有一道题
// 除了被分到别的章之外、另一道悄悄漏掉——这种事不该靠运气。
const counts = new Map();
for (const r of rows) counts.set(r.question, (counts.get(r.question) ?? 0) + 1);
const dup = [...counts].filter(([, n]) => n > 1);
if (dup.length) {
	console.error('✗ 库里有重复题干，按题干匹配不可靠，先处理这些：');
	for (const [q, n] of dup) console.error(`  ${n} 次：${q}`);
	process.exit(1);
}

const update = db.prepare('UPDATE questions SET chapter = ? WHERE id = ?');
const unmapped = [];
let changed = 0;

db.exec('BEGIN');
try {
	for (const r of rows) {
		const want = MAP[r.question];
		if (!want) {
			unmapped.push(r.question);
			continue;
		}
		if (r.chapter === want) continue; // 已经是这一章了，不白写一次
		update.run(want, r.id);
		changed++;
	}
	db.exec('COMMIT');
} catch (err) {
	db.exec('ROLLBACK');
	throw err;
}

// —— 结果 ——
console.log(`\n题库 ${rows.length} 题，本次写入 ${changed} 条`);
const per = db
	.prepare(
		`SELECT chapter, COUNT(*) AS total, COALESCE(SUM(ready), 0) AS ready
		 FROM questions GROUP BY chapter`,
	)
	.all();
const line = (c) => {
	const hit = per.find((p) => p.chapter === c);
	return `  ${c}  ${hit ? `${hit.total} 题，可刷 ${hit.ready}` : '0 题'}`;
};
// 按学科分组报，和刷题页那个下拉的分法一致（overview() 的 facets 也是按学科列的）
for (const [subject, chapters] of Object.entries(CHAPTERS_BY_SUBJECT)) {
	console.log(`\n${subject}`);
	for (const c of chapters) console.log(line(c));
}
console.log(`\n（哪门课都还没分的）`);
console.log(line(UNSORTED));
// 剩下的是白名单外的章节名：手工导入时敲进去的新章、或者还没登记进来的学科。
// 不报出来就会「悄悄多出一章」，下次看分类就说不清它该不该在。
const other = per.filter((p) => !KNOWN.includes(p.chapter));
if (other.length) {
	console.log('\nⓘ 下面这些章不在 CHAPTERS_BY_SUBJECT 里（手工敲的新章？新学科还没登记？）：');
	for (const o of other) console.log(`  ${o.chapter}  ${o.total} 题`);
}

if (unmapped.length) {
	console.log(
		`\n⚠️ 库里这 ${unmapped.length} 道题没有映射（本脚本不会改它们）——` +
			'没在总览里分过章的话，它们就还挂在「未分类」下：' +
			'（在刷题页的总览里点开它就能改，或者补进上面的 MAP 再跑一次）',
	);
	for (const q of unmapped) console.log(`  · ${q}`);
}

// 反向：映射里写了、库里已经没了的题（题被改写或删掉）。不改任何东西，只是提个醒，
// 免得 MAP 慢慢变成一份「说的是另一批题」的假账。
const inDb = new Set(rows.map((r) => r.question));
const stale = Object.keys(MAP).filter((q) => !inDb.has(q));
if (stale.length) {
	console.log(`\n⚠️ 映射里这 ${stale.length} 道题库里已经没有了（题被改写或删了）：`);
	for (const q of stale) console.log(`  · ${q}`);
}

db.close();
