import { chromium } from 'playwright-core';
import { createServer } from 'vite';
import { mkdir, readFile, writeFile } from 'node:fs/promises';

import { measureComponents, compareComponents } from './benchmark-components.mjs';

import { transitions } from './transitions.mjs';
const switching = process.argv.includes('--transitions');
const quality = process.argv.includes('--quality');
const treesOnly = process.argv.includes('--trees');
const components = quality || treesOnly || process.argv.includes('--components');
const frames = Number(process.env.FRAMES ?? (components ? 48 : 120));
const rounds = Number(process.env.ROUNDS ?? 2);
if (![frames, rounds].every(n => Number.isInteger(n) && n > 0)) throw Error('FRAMES e ROUNDS devono essere interi positivi');
const server = await createServer({ optimizeDeps: quality ? { include: ['three/addons/postprocessing/FXAAPass.js', 'three/addons/postprocessing/SMAAPass.js'] } : {}, server: { host: '127.0.0.1', port: 5174, hmr: false }, logLevel: 'error' });
let browser;
try {
	await server.listen();
	browser = await chromium.launch({
		...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' }),
		args: ['--enable-gpu', '--disable-frame-rate-limit', '--disable-gpu-vsync'],
	});
	const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 });
	const errors = [];
	const failed = new Set();
	page.on('pageerror', e => errors.push(e.message));
	page.on('requestfailed', r => {
		if (r.failure()?.errorText !== 'net::ERR_ABORTED') failed.add(r.url().split('?')[0]);
	});
	page.on('response', r => { if (r.status() >= 400) failed.add(r.url().split('?')[0]); });
	page.on('console', m => {
		if (m.text().startsWith('bench ')) console.log(m.text().slice(6));
		if (m.type() === 'error' && !m.location().url.endsWith('/favicon.ico')) errors.push(m.location().url + ' ' + m.text());
	});
	await page.goto(server.resolvedUrls.local[0] + (switching ? '' : '?benchmark'), { waitUntil: 'domcontentloaded' });
	await page.waitForFunction(() => performance.getEntriesByName('pronta').length, null, { timeout: 60000 });
	const folder = '.cache/quality-' + Date.now();
	async function measureQuality() {
		const result = await page.evaluate(async () => (await import('/scripts/quality-browser.js')).setup());
		console.log(folder, result);
		await mkdir(folder, { recursive: true });
		result.runs = [];
		result.images = {};
		for (const name of result.scenes) {
			const count = await page.evaluate(n => window.quality.start(n), name);
			const diff = await page.evaluate(() => window.quality.capture());
			console.log(name, count, diff);
			result.images[name] = diff;
			for (const test of ['base', ...result.variants]) {
				const png = await page.evaluate(t => window.pictures[t], test);
				await writeFile(folder + '/' + name + '-' + test + '.png', Buffer.from(png, 'base64'));
			}
			await page.evaluate(() => { delete window.pictures; });
			result.runs.push(...await page.evaluate(args => window.quality.measure(...args), [name, frames, rounds]));
		}
		return result;
	}
	const result = switching ? await transitions(page) : quality ? await measureQuality() : await page.evaluate(components ? measureComponents : async ({ frames, rounds }) => {
		const { renderer, controls, frameLoop, trees, camera, resolution, occlusion, buildings, post } = window.app;
		const { places } = (await import('/src/cities.ts')).currentCity();
		renderer.setAnimationLoop(null);
		renderer.info.autoReset = false;
		resolution.lock(renderer.getPixelRatio());
		const gl = renderer.getContext();
		const debug = gl.getExtension('WEBGL_debug_renderer_info');
		const gpu = debug && gl.getParameter(debug.UNMASKED_RENDERER_WEBGL);
		console.log('bench ' + gpu);
		const tick = () => new Promise(requestAnimationFrame);
		const go = i => {
			const p = places[i];
			controls.teleport(p.e, p.n, p.up, p.yaw, p.pitch);
		};
		const warm = async n => {
			for (let i = 0; i < n; i++) frameLoop(await tick());
		};
		const jumps = [];
		for (const i of [3, 2, 3, 2, 1]) {
			go(i);
			await warm(45);
			const stale = trees.group.children.filter(m => m.boundingSphere.center.distanceTo(camera.position) - m.boundingSphere.radius > 3200);
			jumps.push({ place: places[i].short, ...trees.stats, stale: stale.length, meshes: trees.group.children.length });
			console.log('bench ' + JSON.stringify(jumps.at(-1)));
		}
		const runs = [];
		const checks = [];
		function pixels(enabled) {
			occlusion.enabled = enabled;
			renderer.info.reset();
			occlusion.render(camera.position, post.render);
			const data = new Uint8Array(gl.drawingBufferWidth * gl.drawingBufferHeight * 4);
			gl.readPixels(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight, gl.RGBA, gl.UNSIGNED_BYTE, data);
			if (gl.getError() !== gl.NO_ERROR || gl.isContextLost()) throw Error('Lettura WebGL fallita');
			return { pixels: new Uint32Array(data.buffer), ...renderer.info.render };
		}
		const scenarios = {
			centro: t => { controls.yaw = (140 + t * 60) * Math.PI / 180; },
			bosco: t => { controls.yaw = (80 + t * 60) * Math.PI / 180; },
			volo: t => controls.teleport(2717600, 1096900 - 600 * t, 180, 170, -15),
			strada: t => controls.teleport(2717210 + 16 * t, 1095950, 1.7, -90, 0),
			pendio: t => controls.teleport(2719100, 1096320, 12, -105 + 40 * t, 8),
			fermo: () => {},
		};
		for (const [name, pose] of Object.entries(scenarios)) {
			go(name === 'bosco' ? 3 : 1);
			for (let i = 0; i < 60; i++) {
				pose(i / 59);
				frameLoop(await tick());
			}
			{
				const a = pixels(false), b = pixels(true);
				let different = 0;
				for (let i = 0; i < a.pixels.length; i++) if (a.pixels[i] !== b.pixels[i]) different++;
				checks.push({ name, different, hidden: occlusion.hidden, savedCalls: a.calls - b.calls, savedTriangles: a.triangles - b.triangles });
				console.log('bench ' + JSON.stringify(checks.at(-1)));
			}
			// Dopo readPixels e il cambio di zona il primo giro può ancora pagare
			// compilazioni e caricamenti. Ripeti il percorso in entrambe le modalità.
			for (const enabled of [false, true]) {
				occlusion.enabled = enabled;
				for (let i = 0; i < frames; i++) {
					pose(i / Math.max(1, frames - 1));
					frameLoop(await tick());
				}
			}
			for (let round = 0; round < rounds; round++) {
				for (const enabled of [!!(round % 2), !(round % 2)]) {
					occlusion.enabled = enabled;
					pose(0);
					await warm(24);
					const samples = [];
					let last = await tick();
					for (let i = 0; i < frames; i++) {
						pose(i / Math.max(1, frames - 1));
						renderer.info.reset();
						const start = performance.now();
						frameLoop(last);
						const cpu = performance.now() - start;
						const { calls, triangles } = renderer.info.render;
						const next = await tick();
						samples.push({ ms: next - last, cpu, calls, triangles, hidden: occlusion.hidden });
						last = next;
					}
					const mean = k => samples.reduce((s, v) => s + v[k], 0) / frames;
					const times = samples.map(s => s.ms).sort((a, b) => a - b);
					const summary = { name, round, enabled, fps: 1000 / mean('ms'), p95: times[Math.ceil(frames * .95) - 1],
						cpu: mean('cpu'), gpuEMA: resolution.gpuMs || null, calls: mean('calls'), triangles: mean('triangles'),
						hidden: mean('hidden'), ...renderer.info.memory, tiles: buildings.visibleTiles.size };
					console.log('bench ' + name + (enabled ? ' ON ' : ' OFF ') + summary.fps.toFixed(1) + ' fps');
					runs.push({ ...summary, samples });
				}
			}
		}
		return { checks, gpu, size: [gl.drawingBufferWidth, gl.drawingBufferHeight], marks: performance.getEntriesByType('mark').map(m => [m.name, m.startTime]), jumps, runs };
	}, { frames, rounds, treesOnly });
	const comparison = switching ? result.pictures : components ? compareComponents(result) : result.checks.map(check => {
		const stats = enabled => {
			const samples = result.runs.filter(r => r.name === check.name && r.enabled === enabled).flatMap(r => r.samples);
			const ms = samples.map(s => s.ms).sort((a, b) => a - b);
			const mean = key => samples.reduce((total, s) => total + s[key], 0) / samples.length;
			return { fps: 1000 / mean('ms'), p95: ms[Math.ceil(ms.length * .95) - 1], triangles: mean('triangles'), calls: mean('calls') };
		};
		const off = stats(false), on = stats(true);
		return { scena: check.name, fpsOff: off.fps.toFixed(1), fpsOn: on.fps.toFixed(1), 'fps %': (100 * (on.fps / off.fps - 1)).toFixed(1),
			p95Off: off.p95.toFixed(1), p95On: on.p95.toFixed(1), 'triangoli %': (100 * (on.triangles / off.triangles - 1)).toFixed(2),
			'draw call Δ': (on.calls - off.calls).toFixed(1), pixelDiversi: check.different };
	});
	console.table(comparison);
	const file = switching ? '.cache/transitions-' + Date.now() + '.json' : quality ? folder + '/results.json' : (treesOnly ? '.cache/trees-' : components ? '.cache/components-' : '.cache/benchmark-') + Date.now() + '.json';
	await mkdir('.cache', { recursive: true });
	await writeFile(file, JSON.stringify({ ...result, comparison, frames, rounds, chrome: browser.version(), errors, failed: [...failed] }, null, 2));
	if (quality) {
		const template = await readFile(new URL('./quality-viewer.html', import.meta.url), 'utf8');
		const { runs, ...summary } = result;
		const content = JSON.stringify({ ...summary, comparison, chrome: browser.version(), frames, rounds }).replaceAll('<', '\\u003c');
		await writeFile(folder + '/index.html', template.replace('__RESULTS__', () => content));
	}
	console.log(file, errors.length, 'errori,', failed.size, 'richieste fallite');
	if (errors.length) console.error(errors.slice(0, 2));
	if (quality && Object.values(result.images).some(d => d.controllo.max)) process.exitCode = 1;
	if (failed.size || errors.length || result.pixelChecks?.some(c => c.different)) process.exitCode = 1;
	if (!switching && !components && (!result.checks.length || result.checks.some(c => c.different) || result.jumps.some(j => j.stale || !j.trees))) process.exitCode = 1;
} finally {
	await browser?.close();
	await server.close();
}
