import assert from 'node:assert/strict';

export async function transitions(page) {
	await page.keyboard.press('l');
	const select = page.locator('#graphics-profile');
	await select.selectOption('performance');
	await page.waitForFunction(() => window.app.post.aa === 'FXAA');
	assert.equal(await page.evaluate(() => localStorage.getItem('ceresio3d.graphics')), 'performance');
	await select.selectOption('auto');
	await page.keyboard.press('Escape');
	return page.evaluate(async () => {
		const { renderer, camera, frameLoop, graphics, controls, post, trees, resolution, atmosphere } = window.app;
		const { places } = (await import('/src/cities.ts')).currentCity();
		const gl = renderer.getContext();
		const debug = gl.getExtension('WEBGL_debug_renderer_info');
		const gpu = debug && gl.getParameter(debug.UNMASKED_RENDERER_WEBGL);
		renderer.setAnimationLoop(null);
		resolution.lock(renderer.getPixelRatio());
		const tick = () => new Promise(requestAnimationFrame);
		const samples = [], pictures = [], automatic = [], motion = [];
		const set = mode => {
			const el = document.querySelector('#graphics-profile');
			el.value = mode;
			el.dispatchEvent(new Event('change'));
		};
		const quantile = (arr, q) => [...arr].sort((a,b) => a-b)[Math.ceil(arr.length*q)-1];
		const stats = arr => ({ n: arr.length, median: quantile(arr,.5), p95: quantile(arr,.95), max: Math.max(...arr), over50: arr.filter(t => t>50).length });
		const log = v => console.log('bench ' + JSON.stringify(v));
		for (const [name, p] of [['bosco', places[3]], ['centro', places[1]]]) {
			set('quality');
			controls.teleport(p.e, p.n, p.up, p.yaw, p.pitch);
			const yaw = controls.yaw;
			for(let i=0;i<150;i++) {
				controls.yaw = yaw + .18*Math.sin(i*Math.PI/50);
				frameLoop(await tick());
			}
			const meshes = trees.group.children.filter(m => m.visible);
			const [near, mid] = trees.benchmark.materials;
			const proxies = meshes.filter(m => m.material === mid.color);
			if (!proxies.length || proxies.some(m => m.castShadow || m.children[0]?.geometry.index.count !== 96 ||
				!m.children[0].castShadow || m.children[0].instanceMatrix !== m.instanceMatrix) ||
				meshes.some(m => m.material === near.color && (!m.castShadow || m.children.length))) throw Error('Ombre inattese');
			let last = await tick();
			let previous = graphics.active;
			const order = ['balanced','performance','quality','performance','balanced','quality'];
			for (let i=0;i<order.length*3;i++) {
				set(order[i%order.length]);
				for (let k=0;k<32;k++) {
					controls.yaw = yaw + .16*Math.sin((i*32+k)*.04);
					frameLoop(last);
					if (graphics.active !== graphics.mode) throw Error('Profilo errato');
					const next = await tick();
					samples.push({name, from:previous, profile:graphics.active, aa:post.aa, k, ms:next-last});
					last=next;
				}
				previous=graphics.active;
			}
			const scene = samples.filter(s => s.name === name);
			log({name, switch:stats(scene.filter(s=>s.k<4).map(s=>s.ms)), stable:stats(scene.filter(s=>s.k>=4).map(s=>s.ms))});
			// Automatica a cadenza simulata: ripetibile anche sulle GPU veloci. `cost` dice quanti ms dura
			// un frame in movimento con il profilo attivo.
			let time = last;
			const auto = async (label, cost, phases, expected) => {
				set('quality');
				set('auto');
				const states = [];
				for (const [seconds, moving, begin] of phases) {
					begin?.();
					for (let t = 0; t < seconds * 1000;) {
						const step = moving ? cost() : 100;
						if (moving) controls.yaw += .0006;
						frameLoop(time += step);
						t += step;
						const state = graphics.active + (graphics.compact ? '-short' : '');
						if (states.at(-1) !== state) {
							states.push(state);
							automatic.push({name, label, state, time});
						}
						await tick();
					}
				}
				log({name, label, states});
				if (states.join() !== expected) throw Error('Automatica, ' + label + ': ' + states);
			};
			if (name === 'bosco') {
				const heavy = () => graphics.active !== 'performance' ? 25 : graphics.compact ? 16 : 22;
				// La scheda grafica è il limite: FXAA, poi alberi ridotti. A camera ferma torna MSAA,
				// le fasce restano; alla ripresa si riparte dal livello trovato, anche dopo una pausa lunga.
				await auto('scena pesante', heavy, [[2, false], [8, true], [3, false], [3, true], [30, false], [2, true]],
					'quality,performance,performance-short,quality-short,performance-short,quality-short,performance-short');
				// La scena si alleggerisce: si risale un gradino alla volta.
				let light = false;
				await auto('scena che si alleggerisce', () => light ? 16 : heavy(),
					[[1, false], [7, true], [20, true, () => { light = true; }]],
					'quality,performance,performance-short,performance,quality');
				// Frame limitati a 30 al secondo: FXAA non rende, si torna indietro e non si riprova subito.
				await auto('schermo lento', () => 33, [[1, false], [12, true]], 'quality,performance,quality');
				// Un frame su dieci dura 120 ms per un caricamento: la media è lenta, la scheda grafica no.
				let count = 0;
				await auto('scatti di caricamento', () => ++count % 10 ? 16 : 120, [[1, false], [8, true]], 'quality');
			}
			set('auto');
			// Fuori misura: stesso fotogramma, stessa luce e ombre. Verifica che
			// tornando alla modalità originale nessuna immagine precedente rimanga nel buffer.
			const w=gl.drawingBufferWidth,h=gl.drawingBufferHeight;
			const read=()=>{
				const buf=new Uint8Array(w*h*4);
				gl.readPixels(0,0,w,h,gl.RGBA,gl.UNSIGNED_BYTE,buf);
				return buf;
			};
			const diff=(a,b)=>{
				let sum=0,changed=0;
				for(let j=0;j<a.length;j+=4){
					const d=Math.max(Math.abs(a[j]-b[j]),Math.abs(a[j+1]-b[j+1]),Math.abs(a[j+2]-b[j+2]));
					sum+=d;
					if(d>=10) changed++;
				}
				return {mean:sum/(a.length/4),percent:changed*100/(a.length/4)};
			};
			for (const light of atmosphere.csm.lights) light.shadow.needsUpdate=true;
			post.render();
			const base=read();
			for(const profile of ['balanced','performance','quality']){
				post.select(profile);
				trees.profile(false,post.samples>0,0);
				post.render();
				const a=read();
				post.render();
				const b=read();
				const row={name,profile,aa:post.aa,delta:diff(a,base),repeat:diff(a,b)};
				log(row);
				pictures.push(row);
				if(row.repeat.mean || (profile==='quality' && row.delta.mean)) throw Error('Frame instabile');
			}
			// Un'altra rotazione con passi di circa un pixel. Confronta i frame
			// adiacenti, separatamente dalle misure dei tempi, anche al cambio di AA.
			const patch = () => {
				const buf = new Uint8Array(768*512*4);
				gl.readPixels(w/2-384,h/2-420,768,512,gl.RGBA,gl.UNSIGNED_BYTE,buf);
				return buf;
			};
			let prior;
			for(const profile of ['quality','balanced','performance','balanced','quality','performance','quality']) {
				set(profile);
				for(let k=0;k<12;k++) {
					controls.yaw += .0005;
					frameLoop(time+=16);
					const pixels=patch();
					if(prior) motion.push({name,profile,k,...diff(pixels,prior)});
					prior=pixels;
					await tick();
				}
			}
			const steps = motion.filter(m=>m.name===name);
			const peaks = steps.filter(s=>s.k===0).map(s=>s.mean);
			const stable = steps.filter(s=>s.k>0).map(s=>s.mean);
			log({name, maxChange:Math.max(...peaks), normal:quantile(stable,.95)});
			if(Math.max(...peaks)>Math.max(10,quantile(stable,.95)*3)) throw Error('Salto visivo');
			if(gl.getError()!==gl.NO_ERROR || gl.isContextLost()) throw Error('Errore WebGL');
		}
		return {gpu,size:[gl.drawingBufferWidth,gl.drawingBufferHeight],samples,pictures,automatic,motion};
	});
}
