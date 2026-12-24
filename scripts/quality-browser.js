import { Group, HalfFloatType, InstancedMesh, WebGLRenderTarget } from 'three';
import { FXAAPass } from 'three/addons/postprocessing/FXAAPass.js';
import { SMAAPass } from 'three/addons/postprocessing/SMAAPass.js';
import { createPost } from '/src/post.ts';
import { currentCity } from '/src/cities.ts';

export async function setup() {
	const { renderer, scene, camera, frameLoop, resolution, controls, post, trees, atmosphere, buildings } = window.app;
	renderer.setAnimationLoop(null);
	renderer.info.autoReset = false;
	resolution.lock(renderer.getPixelRatio());
	const gl = renderer.getContext();
	const debug = gl.getExtension('WEBGL_debug_renderer_info');
	const gpu = debug && gl.getParameter(debug.UNMASKED_RENDERER_WEBGL);
	const width = gl.drawingBufferWidth, height = gl.drawingBufferHeight;
	const counts = format => [...gl.getInternalformatParameter(gl.RENDERBUFFER, format, gl.SAMPLES)];
	const samples = counts(gl.RGBA16F).filter(n => counts(gl.DEPTH_COMPONENT24).includes(n));
	if (!post.hdr || !samples.includes(4)) throw Error('Benchmark per HDR con MSAA 4×');
	const original = post.render;
	function create(samples) {
		const pass = createPost(renderer, scene, camera, { samples });
		pass.setSize(innerWidth, innerHeight, renderer.getPixelRatio());
		return pass;
	}
	const plain = create(0);
	const two = samples.includes(2) ? create(2) : null;
	const fxaa = new FXAAPass(), smaa = new SMAAPass();
	fxaa.setSize(width, height);
	smaa.setSize(width, height);
	await Promise.all([smaa._areaTexture.image.decode(), smaa._searchTexture.image.decode()]);
	fxaa.renderToScreen = true;
	const ldr = new WebGLRenderTarget(width, height, { depthBuffer: false });
	const hdr = new WebGLRenderTarget(width, height, { type: HalfFloatType, depthBuffer: false });
	const linear = source => {
		smaa.render(renderer, hdr, source);
		return hdr;
	};
	let encode;
	function final(output, draw) {
		// Three applica automaticamente ACES e sRGB solo sul canvas. Per FXAA
		// codifica esplicitamente gli stessi colori in un buffer intermedio.
		if (!encode) {
			encode = output.clone();
			encode.uniforms = { ...output.uniforms, toneMappingExposure: { value: renderer.toneMappingExposure } };
			encode.toneMapped = false;
			encode.fragmentShader = '#include <tonemapping_pars_fragment>\n' + output.fragmentShader
				.replace('#include <tonemapping_fragment>', 'gl_FragColor.rgb = ACESFilmicToneMapping(gl_FragColor.rgb);')
				.replace('#include <colorspace_fragment>', 'gl_FragColor = sRGBTransferOETF(gl_FragColor);');
		}
		draw(encode, ldr);
		fxaa.render(renderer, null, ldr);
	}

	// I sostituti condividono matrici e shader di profondità. Il layer 1 è visto
	// solo dalle camere delle ombre. La prova ruota attorno a una posizione fissa.
	const { materials, shadowShapes } = trees.benchmark;
	const shapes = shadowShapes();
	const shadows = new Group();
	const pairs = [];
	function prepare() {
		for (const mesh of trees.group.children) {
			if (!mesh.visible || !mesh.castShadow) continue;
			const level = materials.findIndex(m => m.color === mesh.material);
			const proxy = new InstancedMesh(shapes[level], mesh.material, 0);
			proxy.instanceMatrix = mesh.instanceMatrix;
			proxy.count = mesh.count;
			proxy.boundingSphere = mesh.boundingSphere;
			proxy.customDepthMaterial = mesh.customDepthMaterial;
			proxy.castShadow = true;
			proxy.matrixAutoUpdate = false;
			proxy.layers.set(1);
			shadows.add(proxy);
			pairs.push({ mesh, proxy, level });
		}
	}
	function configure(test) {
		const aa = test.split('+')[0];
		plain.benchmark.linear = aa === 'SMAA' ? linear : null;
		plain.benchmark.final = aa === 'FXAA' ? final : null;
		post.render = aa === 'MSAA2' ? two.render : ['Off', 'FXAA', 'SMAA'].includes(aa) ? plain.render : original;
		const simplified = test === 'Ombre' || test.endsWith('+Ombre');
		const mid = test.endsWith('OmbreMedie');
		for (const { mesh, proxy, level } of pairs) {
			proxy.visible = simplified || (mid && level === 1);
			mesh.castShadow = !proxy.visible;
		}
		if (simplified || mid) scene.add(shadows);
		else shadows.removeFromParent();
		atmosphere.invalidate();
	}
	const variants = [...(two ? ['MSAA2'] : []), 'Off', 'FXAA', 'SMAA', 'OmbreMedie', 'Ombre', ...(two ? ['MSAA2+OmbreMedie'] : []), 'FXAA+OmbreMedie', 'FXAA+Ombre'];
	const { places } = currentCity();
	const scenes = { bosco: places[3], pendio: { e: 2719100, n: 1096320, up: 12, yaw: -85, pitch: 8 },
		centro: places[1], riva: places[0] };
	const tick = () => new Promise(requestAnimationFrame);
	let yaw;
	const pose = t => { controls.yaw = (yaw - 30 + 60 * t) * Math.PI / 180; };
	async function start(name) {
		configure('base');
		shadows.clear();
		pairs.length = 0;
		const p = scenes[name];
		yaw = p.yaw;
		controls.teleport(p.e, p.n, p.up, yaw, p.pitch);
		for (let i = 0; i < 144; i++) {
			pose((i % 72) / 71);
			frameLoop(await tick());
		}
		if (!trees.stats.trees || !buildings.visibleTiles.size) throw Error('Scena incompleta');
		prepare();
		for (const test of [...variants, 'base']) {
			configure(test);
			pose(.5);
			for (let i = 0; i < 5; i++) frameLoop(await tick());
		}
		return pairs.length;
	}
	function check() {
		const err = gl.getError();
		if (gl.isContextLost() || err) throw Error('WebGL ' + err);
	}
	// Tutti i disegni sono sincroni: nessun avanzamento di ora, camera,
	// streaming o riflesso. Aggiorna tutte le cascate per ogni variante.
	function capture() {
		const pictures = {};
		const diff = {};
		let ref;
		for (const test of ['base', ...variants, 'controllo']) {
			configure(test);
			for (const light of atmosphere.csm.lights) light.shadow.needsUpdate = true;
			let actual;
			const previous = scene.onBeforeRender;
			scene.onBeforeRender = () => { actual = gl.getParameter(gl.SAMPLES); };
			try { post.render(); } finally { scene.onBeforeRender = previous; }
			const data = new Uint8Array(width * height * 4);
			gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, data);
			ref ??= data;
			let sum = 0, changed = 0, max = 0, peak = 0;
			for (let i = 0; i < data.length; i += 4) {
				const d = Math.max(Math.abs(data[i]-ref[i]), Math.abs(data[i+1]-ref[i+1]), Math.abs(data[i+2]-ref[i+2]));
				sum += d;
				if (d >= 10) changed++;
				if (d > max) { max = d; peak = i / 4; }
			}
			diff[test] = { actual, percent: 100 * changed / (width * height), mean: sum / (width * height), max, x: peak % width, y: height - 1 - Math.floor(peak / width) };
			if (test !== 'controllo') pictures[test] = renderer.domElement.toDataURL('image/png').split(',')[1];
			check();
		}
		window.pictures = pictures;
		return diff;
	}
	async function measure(name, frames, rounds) {
		const runs = [];
		for (let round = 0; round < rounds; round++) {
			const order = ['base'];
			for (let i = 0; i < variants.length; i += 3) order.push(...variants.slice(i, i + 3), 'base');
			if (round % 2) order.reverse();
			for (const test of order) {
				configure(test);
				for (let i = -16; i < 0; i++) { pose(i / frames); frameLoop(await tick()); }
				let last = await tick();
				const samples = [];
				for (let i = 0; i < frames; i++) {
					pose(i / frames);
					renderer.info.reset();
					frameLoop(last);
					const { calls, triangles } = renderer.info.render;
					const next = await tick();
					samples.push({ ms: next - last, calls, triangles });
					last = next;
				}
				check();
				const ms = samples.reduce((s, f) => s + f.ms, 0) / frames;
				runs.push({ name, round, test, ms, samples });
				console.log('bench ' + [name, round, test, (1000/ms).toFixed(1)].join(' '));
			}
		}
		return runs;
	}
	window.quality = { start, capture, measure };
	return { gpu, size: [width, height], samples, variants, scenes: Object.keys(scenes), shapeTriangles: shapes.map(g => g.index.count / 3) };
}
