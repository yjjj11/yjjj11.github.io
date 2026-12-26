#!/usr/bin/env node
/* 启动包装：把「配置」和「机密」分两个文件注入进程环境。
 *
 * 为什么不直接靠 .env（原先是那么做的）：**Vite 会在构建时把 .env 里的每一个
 * 变量序列化进 dist/server**（就是 SSR 那份 import.meta.env，一个对象字面量）。
 * 于是 src/server/chat.ts 顶上那句「密钥不会被编译进 dist，只在运行时读取」
 * 是假的——只要 .env 里有 DEEPSEEK_API_KEY，构建产物里就有一行明文的
 * `DEEPSEEK_API_KEY: "sk-…"`。实测确认过（dist/server/chunks/chat_*.mjs）。
 * 代价不只是「密钥躺在机器上」：它还架空了 chat.ts 那句「README 说的
 * systemd Environment= 可以随时改、不用重新构建」——process.env 为空时，
 * 兜底命中的正是那个被编译进去的旧值。
 *
 * 所以拆成两个文件：
 *   .env        配置。可以被编译进 dist，无所谓。（URL / 模型名 / 限额）
 *   secrets.env 机密。文件名不匹配 .env*，Vite 不认识它，永远进不了产物。
 *
 * 用法：
 *   node scripts/start.mjs dev   [-- 传给 astro dev 的参数]
 *   node scripts/start.mjs serve [-- 传给 node 的参数]
 * 一般不用直接调，走 npm run dev / npm start 就行。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 极简 .env 解析：KEY=VALUE、# 注释、成对引号。**不做变量展开**——
// 这个文件的作者是我们自己，不需要 dotenv 那一整套语义，
// 而少一个依赖就少一处以后要跟着升级的东西。
function load(file) {
	let text;
	try {
		text = fs.readFileSync(file, 'utf8');
	} catch {
		return false;
	}
	for (const line of text.split('\n')) {
		const s = line.trim();
		if (!s || s.startsWith('#')) continue;
		const i = s.indexOf('=');
		if (i < 1) continue;
		const k = s.slice(0, i).trim();
		let v = s.slice(i + 1).trim();
		if (v.length >= 2 && ((v[0] === '"' && v.at(-1) === '"') || (v[0] === "'" && v.at(-1) === "'"))) {
			v = v.slice(1, -1);
		}
		// 已经存在的**真**环境变量优先。这一条是有意的：systemd 的
		// Environment= 必须能盖过文件，否则「轮换密钥不用重新构建」就不成立。
		if (process.env[k] === undefined) process.env[k] = v;
	}
	return true;
}

// 顺序有讲究：先 .env 再 secrets.env。两个文件变量名不重叠，
// 但万一将来重叠了，机密那份应该赢。
load(path.join(root, '.env'));
const hadSecrets = load(path.join(root, 'secrets.env'));

const [mode, ...rest] = process.argv.slice(2);

/** 把子进程收到的终止信号转出去，Ctrl-C 才能干净地停掉 astro/node。 */
function run(cmd, args, extraEnv) {
	const child = spawn(cmd, args, {
		cwd: root,
		stdio: 'inherit',
		env: { ...process.env, ...extraEnv },
	});
	for (const sig of ['SIGINT', 'SIGTERM']) {
		process.on(sig, () => child.kill(sig));
	}
	child.on('exit', (code, signal) => {
		process.exit(signal ? 128 : (code ?? 0));
	});
}

if (mode === 'dev') {
	// 直接调本地 astro 的入口，不经 shell / npx：
	// npx 在没装全局包时会去网上找，dev 启动不该有这种不确定性。
	run(process.execPath, [path.join(root, 'node_modules/astro/bin/astro.mjs'), 'dev', ...rest]);
} else if (mode === 'serve') {
	if (!hadSecrets) {
		// 只是警告不是错误：站点本身不需要密钥就能跑，只有 /api/chat 会返回
		// 「服务端未配置密钥，请填写你自己的 API Key」。让服务起来比让它起不来好。
		console.error(
			'[start] 警告：没有读到 secrets.env，/api/chat 会以「服务端未配置密钥」拒绝所有请求。\n' +
				'        建一个只含 DEEPSEEK_API_KEY=... 的 secrets.env（权限 600）即可。',
		);
	}
	// HOST 默认 0.0.0.0 而不是 adapter 自带的 localhost：这台机器是 WSL2，
	// 只听 127.0.0.1 的话 Windows 侧的浏览器就连不进来了（WSL2 的端口转发
	// 走的是那个虚拟网卡上的地址）。想收窄成只准本机访问就 HOST=127.0.0.1。
	run(process.execPath, [path.join(root, 'dist/server/entry.mjs'), ...rest], {
		PORT: process.env.PORT || '8080',
		HOST: process.env.HOST || '0.0.0.0',
	});
} else {
	console.error('用法: node scripts/start.mjs <dev|serve> [参数…]');
	process.exit(2);
}
