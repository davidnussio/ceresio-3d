// Eseguita da Playwright nella pagina, in un contesto che si chiude a fine prova.
export async function measureComponents({ frames, rounds, treesOnly }) {
	const { renderer, scene, controls, frameLoop, trees, camera, resolution, buildings, post,
		atmosphere, terrain, facades, lake, occlusion } = window.app;
	const { places } = (await import('/src/cities.ts')).currentCity();
	const { createPost } = await import('/src/post.ts');
	renderer.setAnimationLoop(null);
	renderer.info.autoReset = false;
	resolution.lock(renderer.getPixelRatio());
	occlusion.enabled = false;
	const gl = renderer.getContext();
	const debug = gl.getExtension('WEBGL_debug_renderer_info');
	const gpu = debug && gl.getParameter(debug.UNMASKED_RENDERER_WEBGL);
	console.log('bench ' + gpu);
	if (!post.hdr) throw Error('Il confronto richiede HDR e bloom');
	const { materials, setBands, range } = trees.benchmark;
	const normal = post.render;
	const reflect = lake.reflect;
	const alternate = options => {
		const pass = createPost(renderer, scene, camera, options);
		pass.setSize(innerWidth, innerHeight, renderer.getPixelRatio());
		return pass.render;
	};
	const noAA = alternate({ samples: 0 });
	const noBloom = alternate({ bloom: false });
	const lod = ['vicini', 'medi', 'lontani'];
	const variants = treesOnly ? ['filtra-vicini', 'filtra-medi', 'filtra-lontani', 'filtra-tutti', 'vicini-90m', 'medi-400m', 'fasce-mobile'] : [
		'alberi', ...lod, 'ombre-alberi', 'ombre-medi', 'vicini-90m', 'medi-400m',
		'cascate', 'riflesso', 'facciate', 'MSAA', 'bloom', 'terreno',
	];
	// Prova a posizione fissa: escludi in anticipo le istanze che lo shader
	// ridurrebbe a un punto. I buffer di due livelli possono essere condivisi:
	// prepara copie separate conservando l'ordine degli alberi e i dati originali.
	const buffers = new Map();
	const pixelChecks = [];
	function prepareFilter() {
		for (const mesh of trees.group.children) {
			if (!mesh.visible) continue;
			const level = materials.findIndex(m => m.color === mesh.material);
			const { x, y, w } = materials[level].uBand.value;
			const { instanceMatrix, instanceColor, count } = mesh;
			const original = { instanceMatrix, instanceColor, count };
			const indices = [];
			for (let i = 0; i < count; i++) {
				const a = instanceMatrix.array, j = i * 16 + 12;
				const d = Math.hypot(a[j] - camera.position.x, a[j + 1] - camera.position.y, a[j + 2] - camera.position.z);
				// Un metro di margine rispetto ai limiti di treeWeight e treeReach.
				const reach = range * (0.8 + 0.2 * instanceColor.array[3 * i + 2]);
				if (d >= x - 1 && d <= Math.min(reach, y + 2 * w) + 1) indices.push(i);
			}
			if (indices.length === count) continue;
			const subset = attr => {
				const n = attr.itemSize;
				const data = new Float32Array(Math.max(indices.length, 1) * n);
				indices.forEach((i, k) => data.set(attr.array.subarray(i * n, i * n + n), k * n));
				return new attr.constructor(data, n);
			};
			const filtered = { instanceMatrix: subset(instanceMatrix), instanceColor: subset(instanceColor), count: indices.length };
			buffers.set(mesh, { level, original, filtered });
		}
	}
	function filter(test) {
		for (const [mesh, { level, original, filtered }] of buffers)
			Object.assign(mesh, test === 'filtra-tutti' || test === 'filtra-' + lod[level] ? filtered : original);
	}
	function snapshot() {
		post.render();
		const pixels = new Uint8Array(gl.drawingBufferWidth * gl.drawingBufferHeight * 4);
		gl.readPixels(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
		return new Uint32Array(pixels.buffer);
	}
	// Ogni variante riparte dalla configurazione completa. La posizione non cambia
	// durante la rotazione, quindi dopo il riscaldamento le istanze sono stabili.
	function configure(test) {
		filter(test);
		const mobile = test === 'fasce-mobile';
		setBands(mobile || test === 'vicini-90m' ? 90 : undefined, mobile || test === 'medi-400m' ? 400 : undefined);
		for (let i = 0; i < materials.length; i++) materials[i].color.visible = test !== lod[i] && test !== 'alberi';
		for (const mesh of trees.group.children) {
			const medium = mesh.material === materials[1].color;
			mesh.castShadow = test !== 'ombre-alberi' && (mesh.material === materials[0].color || (medium && test !== 'ombre-medi'));
		}
		renderer.shadowMap.autoUpdate = test !== 'cascate';
		renderer.shadowMap.needsUpdate = false;
		lake.reflect = test === 'riflesso' ? () => {} : reflect;
		facades.enabled = test !== 'facciate';
		terrain.group.visible = test !== 'terreno';
		post.render = test === 'MSAA' ? noAA : test === 'bloom' ? noBloom : normal;
		atmosphere.invalidate();
	}

	const tick = () => new Promise(requestAnimationFrame);
	const runs = [];
	const scenarios = {
		bosco: places[3],
		pendio: { e: 2719100, n: 1096320, up: 12, yaw: -85, pitch: 8 },
		centro: places[1],
		strada: { e: 2717210, n: 1095950, up: 1.7, yaw: -90, pitch: 0 },
	};
	for (const [name, p] of Object.entries(scenarios)) {
		if (treesOnly && name !== 'bosco' && name !== 'pendio') continue;
		configure('base');
		buffers.clear();
		controls.teleport(p.e, p.n, p.up, p.yaw, p.pitch);
		const pose = t => { controls.yaw = (p.yaw - 30 + 60 * t) * Math.PI / 180; };
		for (let i = 0; i < 144; i++) {
			pose((i % 72) / 71);
			frameLoop(await tick());
		}
		if (!trees.stats.trees || !buildings.visibleTiles.size) throw Error('Scena incompleta: ' + name);
		if (treesOnly) {
			prepareFilter();
			const a = snapshot();
			filter('filtra-tutti');
			const b = snapshot();
			filter('base');
			let different = 0;
			for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) different++;
			pixelChecks.push({ name, different, meshes: buffers.size });
			console.log('bench ' + JSON.stringify(pixelChecks.at(-1)));
		}
		for (let round = 0; round < rounds; round++) {
			// Un riferimento ogni quattro varianti. Al giro successivo inverti l'ordine.
			const order = ['base'];
			for (let i = 0; i < variants.length; i += 4) order.push(...variants.slice(i, i + 4), 'base');
			if (round % 2) order.reverse();
			for (const test of order) {
				configure(test);
				for (let i = 0; i < 16; i++) {
					pose((i - 16) / frames);
					frameLoop(await tick());
				}
				const samples = [];
				let last = await tick();
				for (let i = 0; i < frames; i++) {
					pose(i / frames);
					renderer.info.reset();
					const start = performance.now();
					frameLoop(last);
					const cpu = performance.now() - start;
					const { calls, triangles } = renderer.info.render;
					const next = await tick();
					samples.push({ ms: next - last, cpu, calls, triangles });
					last = next;
				}
				if (gl.isContextLost() || gl.getError() !== gl.NO_ERROR) throw Error('Errore WebGL: ' + name + ' ' + test);
				const ms = samples.reduce((s, f) => s + f.ms, 0) / frames;
				runs.push({ name, round, test, ms, tiles: buildings.visibleTiles.size, trees: { ...trees.stats }, samples });
				console.log('bench ' + [name, round, test, (1000 / ms).toFixed(1), 'fps'].join(' '));
			}
		}
	}
	return { gpu, size: [gl.drawingBufferWidth, gl.drawingBufferHeight], variants, runs, pixelChecks };
}

export function compareComponents({ variants, runs }) {
	const mean = values => values.reduce((a, b) => a + b, 0) / values.length;
	const comparison = [];
	for (const name of new Set(runs.map(r => r.name))) {
		const scene = runs.filter(r => r.name === name);
		for (const test of variants) {
			const pairs = [];
			for (const [i, run] of scene.entries()) {
				if (run.test !== test) continue;
				const before = scene.slice(0, i).findLast(r => r.test === 'base');
				const after = scene.slice(i + 1).find(r => r.test === 'base');
				const delta = key => mean([...before.samples, ...after.samples].map(s => s[key])) - mean(run.samples.map(s => s[key]));
				pairs.push({ ms: run.ms, base: (before.ms + after.ms) / 2, triangles: delta('triangles'), calls: delta('calls') });
			}
			const avg = key => mean(pairs.map(p => p[key]));
			const ms = avg('ms'), base = avg('base');
			comparison.push({ scena: name, prova: test, fpsBase: +(1000 / base).toFixed(1), fps: +(1000 / ms).toFixed(1),
				'fps %': +(100 * (base / ms - 1)).toFixed(1), msRisparmiati: +(base - ms).toFixed(2),
				triangoliRisparmiati: Math.round(avg('triangles')), drawRisparmiate: Math.round(avg('calls')),
				giriMigliori: pairs.filter(p => p.ms < p.base).length });
		}
	}
	return comparison;
}
