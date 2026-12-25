import type { PerspectiveCamera } from 'three';
import { isWheelNotch, type NavigatorControls } from './controls';
import { type GeoFrame, overviewPieces } from './geo';

const MOSAIC_PX_PER_KM = 160; // risoluzione del mosaico di ortofoto finché la mappa resta piccola
const SMALL_SIZE = 210; // px, lato della minimappa
const SMALL_WINDOW = 2500; // m inquadrati dalla minimappa
const REDRAW_MS = 66;
const MIN_MPP = 1.5; // m per pixel CSS allo zoom massimo della mappa grande
const WHEEL_ZOOM = 1.3; // fattore di uno scatto di rotella
const CLICK_SLOP = 6; // px: oltre, è un trascinamento e non un clic
const SCALES = [2000, 1000, 500, 200, 100, 50]; // m, lunghezze possibili della scala
// Pixel del mosaico dettagliato, caricato alla prima apertura della mappa grande
const DETAIL_PIXELS = matchMedia('(pointer: coarse)').matches ? 4e6 : 16e6;

interface PlaceName {
	name: string;
	kind: 'lago' | 'paese' | 'vetta' | 'quartiere' | 'luogo' | 'fiume' | 'zona';
	e: number;
	n: number;
	h?: number;
}

// Stile per categoria; l'ordine del file names.json è già la priorità.
const NAME_STYLE: Record<PlaceName['kind'], { font: string; color: string }> = {
	lago: { font: 'italic 600 13px', color: '#bfe3ff' },
	paese: { font: '600 12px', color: '#ffffff' },
	vetta: { font: '600 11px', color: '#ffe7b0' },
	quartiere: { font: '500 10.5px', color: '#f1f1f1' },
	luogo: { font: '500 10.5px', color: '#f1f1f1' },
	fiume: { font: 'italic 500 10px', color: '#bfe3ff' },
	zona: { font: 'italic 500 10px', color: '#dfe6d8' },
};

/**
 * Minimappa con l'ortofoto: in piccolo segue la posizione (nord in alto),
 * con M si allarga a tutta l'area e un clic porta in quel punto.
 * Da grande si ingrandisce (rotella, pizzico) e si sposta (trascinando o con due dita
 * sul trackpad); Esc, M o un clic fuori la chiudono.
 */
export class Minimap {
	private mosaic = document.createElement('canvas');
	private canvas = document.createElement('canvas');
	private ctx: CanvasRenderingContext2D;
	private root = document.createElement('div');
	private backdrop = document.createElement('div');
	private big = false;
	private last = 0;
	private dpr = Math.min(devicePixelRatio, 2);
	private names: PlaceName[] = [];
	// Mappa grande: ingrandimento (1 = tutta l'area) e centro in LV95
	private zoom = 1;
	private ce = 0;
	private cn = 0;
	private pointers = new Map<number, { x: number; y: number }>();
	private moved = 0;
	private detail: 'no' | 'loading' | 'done' = 'no';

	/**
	 * Ortofoto dell'area o di una sua parte (riga 0 = sud, come la fornisce `Ortho.onOverview`): diventa
	 * lo sfondo. `part` è la parte coperta, in frazioni dall'angolo sud-ovest.
	 */
	setOverview(image: ImageBitmap, part: { x: number; y: number; width: number; height: number }) {
		if (this.detail === 'done') return; // c'è già il mosaico dettagliato
		const { width, height } = this.mosaic;
		const ctx = this.mosaic.getContext('2d')!;
		ctx.save();
		ctx.translate(0, height);
		ctx.scale(1, -1);
		ctx.drawImage(image, part.x * width, part.y * height, part.width * width, part.height * height);
		ctx.restore();
		this.last = 0; // ridisegna subito
	}

	constructor(
		private frame: GeoFrame,
		private camera: PerspectiveCamera,
		private controls: NavigatorControls,
		private onTeleport?: (e: number, n: number) => void,
		/** Nome del paese da scrivere più grande (la città scelta). */
		private mainPlace = '',
	) {
		const { area } = frame.meta;
		const wKm = (area.e1 - area.e0) / 1000;
		const hKm = (area.n1 - area.n0) / 1000;
		this.mosaic.width = wKm * MOSAIC_PX_PER_KM;
		this.mosaic.height = hKm * MOSAIC_PX_PER_KM;
		const mctx = this.mosaic.getContext('2d')!;
		mctx.fillStyle = '#2b3540';
		mctx.fillRect(0, 0, this.mosaic.width, this.mosaic.height);
		fetch(frame.dataUrl('names.json'))
			.then((r) => (r.ok ? r.json() : []))
			.then((names: PlaceName[]) => {
				this.names = names;
				this.last = 0;
			})
			.catch(() => {});

		this.root.id = 'minimap';
		this.root.title = 'M: mappa grande';
		this.root.appendChild(this.canvas);
		// sotto la mappa grande: copre la scena, così un clic fuori chiude e basta
		this.backdrop.id = 'minimap-backdrop';
		this.backdrop.addEventListener('click', () => this.big && this.toggle());
		document.body.append(this.backdrop, this.root);
		this.ctx = this.canvas.getContext('2d')!;
		this.resize();

		window.addEventListener('resize', () => this.resize());
		window.addEventListener('keydown', (ev) => {
			if (ev.code === 'KeyM') this.toggle();
		});
		// Esc chiude solo la mappa: in cattura, prima che lo vedano il percorso o i pannelli
		window.addEventListener(
			'keydown',
			(ev) => {
				if (ev.code !== 'Escape' || !this.big) return;
				ev.stopImmediatePropagation();
				this.toggle();
			},
			{ capture: true },
		);
		this.canvas.addEventListener('click', (ev) => {
			if (!this.big) {
				this.toggle();
				return;
			}
			if (this.moved > CLICK_SLOP) return; // era un trascinamento
			const [px, py] = this.toCanvas(ev);
			const { e, n } = this.toLV95(px, py);
			if (this.frame.contains(e, n)) {
				this.onTeleport?.(e, n);
				this.toggle();
			}
		});
		this.bindPanZoom();
	}

	/** Mappa grande: trascinare sposta, rotella e pizzico ingrandiscono attorno al puntatore. */
	private bindPanZoom() {
		const { canvas, pointers } = this;
		const spread = () => {
			const [a, b] = [...pointers.values()];
			return { d: Math.hypot(a.x - b.x, a.y - b.y), x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
		};
		canvas.addEventListener('pointerdown', (ev) => {
			if (!this.big || (ev.pointerType === 'mouse' && ev.button !== 0)) return;
			canvas.setPointerCapture(ev.pointerId);
			pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
			if (pointers.size === 1) this.moved = 0;
		});
		canvas.addEventListener('pointermove', (ev) => {
			const p = pointers.get(ev.pointerId);
			if (!p) return;
			const before = pointers.size === 2 ? spread() : null;
			const dx = ev.clientX - p.x;
			const dy = ev.clientY - p.y;
			p.x = ev.clientX;
			p.y = ev.clientY;
			if (before) {
				const after = spread();
				this.moved = Infinity;
				this.pan(after.x - before.x, after.y - before.y);
				if (before.d > 0 && after.d > 0) this.zoomAt(after.x, after.y, after.d / before.d);
			} else if (pointers.size === 1) {
				this.moved += Math.abs(dx) + Math.abs(dy);
				if (this.moved > CLICK_SLOP) this.pan(dx, dy);
				this.root.classList.toggle('dragging', this.moved > CLICK_SLOP);
			}
		});
		const release = (ev: PointerEvent) => {
			if (!pointers.delete(ev.pointerId)) return;
			if (pointers.size === 0) this.root.classList.remove('dragging');
		};
		canvas.addEventListener('pointerup', release);
		canvas.addEventListener('pointercancel', release);
		canvas.addEventListener(
			'wheel',
			(ev) => {
				if (!this.big) return;
				ev.preventDefault();
				if (isWheelNotch(ev)) this.zoomAt(ev.clientX, ev.clientY, WHEEL_ZOOM ** -Math.sign(ev.deltaY));
				else if (ev.ctrlKey) this.zoomAt(ev.clientX, ev.clientY, Math.exp(-ev.deltaY * 0.01)); // pizzico sul trackpad
				else this.pan(-ev.deltaX, -ev.deltaY); // due dita sul trackpad
			},
			{ passive: false },
		);
	}

	/** Da un evento del puntatore ai pixel del canvas. */
	private toCanvas(ev: { clientX: number; clientY: number }) {
		const r = this.canvas.getBoundingClientRect();
		return [(ev.clientX - r.left) * this.dpr, (ev.clientY - r.top) * this.dpr];
	}

	/** Metri per pixel del canvas con tutta l'area inquadrata. */
	private fitMpp() {
		const { area } = this.frame.meta;
		return (area.e1 - area.e0) / this.canvas.width;
	}

	/** Tiene lo zoom nei limiti e la finestra dentro l'area. */
	private clampView() {
		const { area } = this.frame.meta;
		const maxZoom = Math.max(1, (this.fitMpp() * this.dpr) / MIN_MPP);
		this.zoom = Math.min(Math.max(this.zoom, 1), maxZoom);
		const mpp = this.fitMpp() / this.zoom;
		const halfE = (this.canvas.width / 2) * mpp;
		const halfN = (this.canvas.height / 2) * mpp;
		this.ce = Math.min(Math.max(this.ce, area.e0 + halfE), area.e1 - halfE);
		this.cn = Math.min(Math.max(this.cn, area.n0 + halfN), area.n1 - halfN);
		this.last = 0; // ridisegna al prossimo fotogramma
	}

	/** Sposta la mappa grande di (dx, dy) pixel CSS, come un trascinamento. */
	private pan(dx: number, dy: number) {
		const mpp = (this.fitMpp() / this.zoom) * this.dpr;
		this.ce -= dx * mpp;
		this.cn += dy * mpp;
		this.clampView();
	}

	/** Ingrandisce di `factor` tenendo fermo il punto sotto (clientX, clientY). */
	private zoomAt(clientX: number, clientY: number, factor: number) {
		const [px, py] = this.toCanvas({ clientX, clientY });
		const anchor = this.toLV95(px, py);
		this.zoom *= factor;
		this.clampView(); // prima i limiti dello zoom, poi il centro
		const mpp = this.fitMpp() / this.zoom;
		this.ce = anchor.e - (px - this.canvas.width / 2) * mpp;
		this.cn = anchor.n + (py - this.canvas.height / 2) * mpp;
		this.clampView();
	}

	/**
	 * Ortofoto d'insieme a risoluzione piena per la mappa grande: si scarica (dalla cache
	 * del browser) solo alla prima apertura, così chi non apre la mappa non ne paga la memoria.
	 */
	private async loadDetail() {
		if (this.detail !== 'no') return;
		this.detail = 'loading';
		try {
			const { area, overviewPx } = this.frame.meta;
			const wKm = (area.e1 - area.e0) / 1000;
			const hKm = (area.n1 - area.n0) / 1000;
			const perKm = Math.min(overviewPx, Math.floor(Math.sqrt(DETAIL_PIXELS / (wKm * hKm))));
			if (perKm <= MOSAIC_PX_PER_KM) return;
			const { height, pieces } = overviewPieces(this.frame.meta);
			const images = await Promise.all(
				pieces.map(async (piece) => {
					const res = await fetch(this.frame.dataUrl(piece.name));
					if (!res.ok) throw new Error(`${piece.name}: ${res.status}`);
					return createImageBitmap(await res.blob());
				}),
			);
			const mosaic = document.createElement('canvas');
			mosaic.width = Math.round(wKm * perKm);
			mosaic.height = Math.round(hKm * perKm);
			const ctx = mosaic.getContext('2d')!;
			ctx.imageSmoothingQuality = 'high';
			// i pezzi contano da sud, il canvas da nord
			const scale = perKm / overviewPx;
			pieces.forEach((piece, i) => {
				ctx.drawImage(images[i], piece.x * scale, (height - piece.y - piece.height) * scale, piece.width * scale, piece.height * scale);
				images[i].close();
			});
			this.mosaic = mosaic;
			this.detail = 'done';
			this.last = 0;
		} catch (err) {
			this.detail = 'no'; // si riprova alla prossima apertura
			console.warn('Mappa grande: ortofoto dettagliata non caricata', err);
		}
	}

	get isBig() {
		return this.big;
	}

	toggle() {
		this.big = !this.big;
		this.root.classList.toggle('big', this.big);
		this.root.classList.remove('dragging');
		this.backdrop.classList.toggle('open', this.big);
		this.root.title = this.big ? '' : 'M: mappa grande';
		this.pointers.clear();
		if (this.big) {
			if (document.pointerLockElement) document.exitPointerLock();
			const { area } = this.frame.meta;
			this.zoom = 1;
			this.ce = (area.e0 + area.e1) / 2;
			this.cn = (area.n0 + area.n1) / 2;
			void this.loadDetail();
		}
		this.resize();
	}

	resize() {
		const { area } = this.frame.meta;
		// sugli schermi stretti (smartphone) la minimappa è più piccola
		const small = Math.min(SMALL_SIZE, Math.round(Math.min(innerWidth, innerHeight) * 0.34));
		let w = small;
		let h = small;
		if (this.big) {
			const aspect = (area.e1 - area.e0) / (area.n1 - area.n0);
			h = Math.min(innerHeight * 0.8, (innerWidth * 0.8) / aspect);
			w = h * aspect;
		}
		this.canvas.style.width = `${w}px`;
		this.canvas.style.height = `${h}px`;
		this.canvas.width = Math.round(w * this.dpr);
		this.canvas.height = Math.round(h * this.dpr);
		if (this.big) this.clampView();
		this.last = 0;
	}

	/** Finestra visibile in LV95: centro e metri per pixel del canvas. */
	private view() {
		if (this.big) return { ce: this.ce, cn: this.cn, mpp: this.fitMpp() / this.zoom };
		const { e, n } = this.frame.toLV95(this.camera.position.x, this.camera.position.z);
		return { ce: e, cn: n, mpp: SMALL_WINDOW / this.canvas.width };
	}

	private toLV95(px: number, py: number) {
		const v = this.view();
		return {
			e: v.ce + (px - this.canvas.width / 2) * v.mpp,
			n: v.cn - (py - this.canvas.height / 2) * v.mpp,
		};
	}

	/**
	 * Etichette dei toponimi, in ordine di priorità: si salta quella che
	 * si sovrapporrebbe a una già disegnata, alla freccia o agli indicatori.
	 */
	private drawNames(toPx: (e: number, n: number) => number[], px: number, py: number, scaleLen: number, hintWidth: number) {
		const { ctx, canvas } = this;
		const s = this.dpr;
		const W = canvas.width;
		const H = canvas.height;
		const pad = 2 * s;
		const taken: [number, number, number, number][] = [
			[px - 14 * s, py - 14 * s, px + 14 * s, py + 14 * s], // freccia
			[W - 26 * s, 0, W, 26 * s], // nord
			[0, H - 24 * s, scaleLen + 60 * s, H], // scala
		];
		if (hintWidth) taken.push([(W - hintWidth) / 2 - 8 * s, 0, (W + hintWidth) / 2 + 8 * s, 28 * s]);
		const free = (r: [number, number, number, number]) =>
			r[0] >= 0 && r[1] >= 0 && r[2] <= W && r[3] <= H &&
			!taken.some((t) => r[0] < t[2] && r[2] > t[0] && r[1] < t[3] && r[3] > t[1]);

		ctx.textAlign = 'center';
		ctx.textBaseline = 'middle';
		ctx.lineJoin = 'round';
		for (const place of this.names) {
			const [x, y] = toPx(place.e, place.n);
			if (x < -50 * s || x > W + 50 * s || y < -20 * s || y > H + 20 * s) continue;
			const style = NAME_STYLE[place.kind];
			const size = place.kind === 'paese' && place.name === this.mainPlace ? 1.25 : 1;
			ctx.font = style.font.replace(/([\d.]+)px/, (_, v) => `${+v * s * size}px`) + ' system-ui, sans-serif';
			const text = place.kind === 'vetta' && place.h ? `${place.name} ${place.h}` : place.name;
			const tw = ctx.measureText(text).width;
			const th = 12 * s * size;
			// le vette hanno il triangolo sul punto e il nome sotto
			const ty = place.kind === 'vetta' ? y + 10 * s : y;
			const rect: [number, number, number, number] = [x - tw / 2 - pad, ty - th / 2 - pad, x + tw / 2 + pad, ty + th / 2 + pad];
			if (place.kind === 'vetta') rect[1] = y - 6 * s;
			if (!free(rect)) continue;
			taken.push(rect);

			if (place.kind === 'vetta') {
				ctx.beginPath();
				ctx.moveTo(x, y - 4.5 * s);
				ctx.lineTo(x + 4.5 * s, y + 3.5 * s);
				ctx.lineTo(x - 4.5 * s, y + 3.5 * s);
				ctx.closePath();
				ctx.fillStyle = style.color;
				ctx.strokeStyle = 'rgba(0, 0, 0, 0.75)';
				ctx.lineWidth = 1.5 * s;
				ctx.stroke();
				ctx.fill();
			}
			ctx.strokeStyle = 'rgba(10, 14, 20, 0.85)';
			ctx.lineWidth = 3 * s;
			ctx.strokeText(text, x, ty);
			ctx.fillStyle = style.color;
			ctx.fillText(text, x, ty);
		}
	}

	update(now = performance.now()) {
		if (now - this.last < REDRAW_MS) return;
		this.last = now;
		const { ctx, canvas } = this;
		const { area } = this.frame.meta;
		const v = this.view();
		const W = canvas.width;
		const H = canvas.height;
		const toPx = (e: number, n: number) => [W / 2 + (e - v.ce) / v.mpp, H / 2 - (n - v.cn) / v.mpp];

		ctx.fillStyle = '#1b2530';
		ctx.fillRect(0, 0, W, H);
		// ritaglio del mosaico corrispondente alla finestra (solo la parte visibile: da
		// ingrandita, l'area intera sarebbe decine di volte più grande del canvas)
		const mx = this.mosaic.width / (area.e1 - area.e0); // pixel del mosaico per metro
		const my = this.mosaic.height / (area.n1 - area.n0);
		const w0 = Math.max(area.e0, v.ce - (W / 2) * v.mpp);
		const w1 = Math.min(area.e1, v.ce + (W / 2) * v.mpp);
		const s0 = Math.max(area.n0, v.cn - (H / 2) * v.mpp);
		const s1 = Math.min(area.n1, v.cn + (H / 2) * v.mpp);
		if (w1 > w0 && s1 > s0) {
			const [x0, y0] = toPx(w0, s1);
			const [x1, y1] = toPx(w1, s0);
			ctx.imageSmoothingQuality = 'high';
			ctx.drawImage(this.mosaic, (w0 - area.e0) * mx, (area.n1 - s1) * my, (w1 - w0) * mx, (s1 - s0) * my, x0, y0, x1 - x0, y1 - y0);
		}

		const s = this.dpr;
		const scaleM = this.big ? (SCALES.find((m) => m / v.mpp <= 220 * s) ?? SCALES[SCALES.length - 1]) : 500;
		const len = scaleM / v.mpp;
		ctx.font = `600 ${11 * s}px system-ui, sans-serif`;
		const hints = document.body.classList.contains('touch')
			? ['Tocca: vai lì · pizzica: zoom · trascina: sposta', 'Tocca un punto per andarci']
			: ['Clic: vai lì · rotella: zoom · trascina: sposta · Esc: chiudi', 'Clic: vai lì · Esc: chiudi'];
		// la prima che ci sta, lasciando libero l'angolo del nord
		const hint = this.big ? hints.find((t) => ctx.measureText(t).width <= W - 64 * s) : undefined;
		const hintWidth = hint ? ctx.measureText(hint).width : 0;

		const { e, n } = this.frame.toLV95(this.camera.position.x, this.camera.position.z);
		const [px, py] = toPx(e, n);
		this.drawNames(toPx, px, py, len, hintWidth);

		// posizione e cono di vista
		const heading = -this.controls.yaw; // 0 = nord, orario
		const halfFov = Math.atan(Math.tan((this.camera.fov * Math.PI) / 360) * this.camera.aspect);
		const coneLen = (this.big ? 40 : 55) * s;
		ctx.save();
		ctx.translate(px, py);
		ctx.rotate(heading);
		const grad = ctx.createRadialGradient(0, 0, 0, 0, 0, coneLen);
		grad.addColorStop(0, 'rgba(255, 217, 138, 0.55)');
		grad.addColorStop(1, 'rgba(255, 217, 138, 0)');
		ctx.fillStyle = grad;
		ctx.beginPath();
		ctx.moveTo(0, 0);
		ctx.arc(0, 0, coneLen, -Math.PI / 2 - halfFov, -Math.PI / 2 + halfFov);
		ctx.closePath();
		ctx.fill();
		// freccia
		ctx.beginPath();
		ctx.moveTo(0, -9 * s);
		ctx.lineTo(6 * s, 7 * s);
		ctx.lineTo(0, 3.5 * s);
		ctx.lineTo(-6 * s, 7 * s);
		ctx.closePath();
		ctx.fillStyle = '#ffd98a';
		ctx.strokeStyle = 'rgba(0, 0, 0, 0.8)';
		ctx.lineWidth = 1.5 * s;
		ctx.fill();
		ctx.stroke();
		ctx.restore();

		// nord e scala
		ctx.font = `600 ${11 * s}px system-ui, sans-serif`;
		ctx.textAlign = 'center';
		ctx.textBaseline = 'middle';
		ctx.fillStyle = 'rgba(18, 24, 32, 0.7)';
		ctx.beginPath();
		ctx.arc(W - 14 * s, 14 * s, 9 * s, 0, Math.PI * 2);
		ctx.fill();
		ctx.fillStyle = '#fff';
		ctx.fillText('N', W - 14 * s, 14.5 * s);

		const sx = 10 * s;
		const sy = H - 12 * s;
		ctx.strokeStyle = '#fff';
		ctx.lineWidth = 2 * s;
		ctx.shadowColor = 'rgba(0,0,0,0.8)';
		ctx.shadowBlur = 3 * s;
		ctx.beginPath();
		ctx.moveTo(sx, sy - 4 * s);
		ctx.lineTo(sx, sy);
		ctx.lineTo(sx + len, sy);
		ctx.lineTo(sx + len, sy - 4 * s);
		ctx.stroke();
		ctx.textAlign = 'left';
		ctx.fillStyle = '#fff';
		ctx.fillText(scaleM >= 1000 ? `${scaleM / 1000} km` : `${scaleM} m`, sx + len + 5 * s, sy - 2 * s);
		if (hint) {
			ctx.textAlign = 'center';
			ctx.fillText(hint, W / 2, 16 * s);
		}
		ctx.shadowBlur = 0;
	}
}
