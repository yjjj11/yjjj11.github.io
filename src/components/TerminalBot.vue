<!--
	站长形象：一个终端机器人，站在 /home/ 的终端窗格右侧空区，点击进对话页。

	全站唯一一个 Vue 岛。为它单独引入整个 Vue runtime 是笔不小的开销
	（/home/ 会多出约 29 KB gzip：runtime 24.9 + 岛 1.0 + 引导 3.4），
	值得的边界很窄：**只有这个组件**。
	聊天页刻意保持原生 JS——那页有 163 项 jsdom 回归盯着，重写收益抵不过风险。

	**这个 SFC 刻意不写 <style>**，所有视觉都在 global.css 的 `.term-bot*` 里。
	两个理由：
	  1. 水合前不会闪——SSR 出来的首帧就是最终样子，不用等 CSS chunk 下载
	  2. 不会污染全站——SFC 的 <style> 走 Vite 的 CSS 管线，一旦哪天这个组件被
	     更靠外的 layout 引用，样式就会跟着扩散出去（ChatWidget 当年就是这么漏的）
	这和 TerminalHero.astro「没有 style、样式全在 global.css」是同一条约定。

	渐进增强：外壳是 .astro 里的静态定位槽，SSR 出来就是一个真的 <a href="/chat/">。
	JS 没加载、加载失败、被禁用——它都还是一个样式完好、可点击的链接，
	只是少了眨眼和台词轮换。
-->
<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue';

// 台词。SSR 初值必须是 LINES[0]——水合时如果两边渲染出的文本不一致，
// Vue 会报 hydration mismatch 并把整块丢掉。
const LINES: string[] = [
	'点击我，和站长的 AI 聊聊 →',
	'文章、项目、踩坑都在这儿',
	'>_ ai-chat v6 在线',
	'项目 / 面经 / 踩坑，随便问',
	'按 Enter 也行',
];

const line = ref<string>(LINES[0]);
let timer: number | undefined;

// 定时器只在 onMounted 里起：SSR 阶段没有 window，
// 而且这个轮换完全属于「锦上添花」，不该进关键路径。
onMounted(() => {
	let i = 0;
	timer = window.setInterval(() => {
		i = (i + 1) % LINES.length;
		line.value = LINES[i];
	}, 4500);
});

// 组件卸载（比如将来加了页面内导航）时必须清掉，
// 否则定时器会一直拿着一个已经不在页面上的 ref。
onUnmounted(() => {
	if (timer !== undefined) window.clearInterval(timer);
});
</script>

<template>
	<a class="term-bot" href="/chat/" aria-label="和站长的 AI 助手聊天">
		<svg class="term-bot-svg" viewBox="0 0 120 150" role="img" aria-hidden="true" focusable="false">
			<!-- 天线 + 顶上那点绿色呼吸灯 -->
			<line class="tb-antenna" x1="60" y1="18" x2="60" y2="34" />
			<circle class="tb-lamp" cx="60" cy="15" r="4" />

			<!-- 脑袋。圆角矩形，和终端窗格一个语系 -->
			<rect class="tb-head" x="18" y="34" width="84" height="58" rx="8" />

			<!--
				眼睛画成 >_ 两个 path，不用 <text>：
				<text> 的字形宽度取决于系统字体，SSR 出来的位置会随机器漂移，
				而这个岛首帧就要是最终样子。path 的坐标是死的。
			-->
			<g class="tb-eyes">
				<path d="M34 56 L48 63 L34 70" />
				<path d="M58 70 L74 70" />
			</g>

			<!-- 脖子 -->
			<rect class="tb-neck" x="52" y="92" width="16" height="10" />

			<!-- 机身 + 胸口散热槽 -->
			<rect class="tb-body" x="26" y="102" width="68" height="44" rx="8" />
			<line class="tb-slot" x1="40" y1="116" x2="80" y2="116" />
			<line class="tb-slot" x1="40" y1="124" x2="80" y2="124" />
			<line class="tb-slot" x1="40" y1="132" x2="62" y2="132" />

			<!-- 两只脚，让它「站」在窗格里 -->
			<rect class="tb-foot" x="34" y="146" width="20" height="6" rx="3" />
			<rect class="tb-foot" x="66" y="146" width="20" height="6" rx="3" />
		</svg>

		<span class="term-bot-line">{{ line }}</span>
	</a>
</template>
