import type { PerspectiveCamera } from 'three';
import type { NavigatorControls } from './controls';
import type { GeoFrame } from './geo';

const MOSAIC_PX_PER_KM = 160; // risoluzione del mosaico di ortofoto
const SMALL_SIZE = 210; // px, lato della minimappa
const SMALL_WINDOW = 2500; // m inquadrati dalla minimappa
const REDRAW_MS = 66;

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
 */
export class Minimap {
	private mosaic = document.createElement('canvas');
	private canvas = document.createElement('canvas');
	private ctx: CanvasRenderingContext2D;
	private root = document.createElement('div');
	private big = false;
	private last = 0;
	private dpr = Math.min(devicePixelRatio, 2);
	private names: PlaceName[] = [];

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
		for (let n = area.n0; n < area.n1; n += 1000)
			for (let e = area.e0; e < area.e1; e += 1000) {
				const img = new Image();
				img.onload = () => {
					mctx.drawImage(
						img,
						((e - area.e0) / 1000) * MOSAIC_PX_PER_KM,
						((area.n1 - n - 1000) / 1000) * MOSAIC_PX_PER_KM,
						MOSAIC_PX_PER_KM,
						MOSAIC_PX_PER_KM,
					);
					this.last = 0; // ridisegna subito
				};
				img.src = `${frame.dataDir}ortho/${e / 1000}_${n / 1000}.jpg`;
			}

		fetch(`${frame.dataDir}names.json`)
			.then((r) => (r.ok ? r.json() : []))
			.then((names: PlaceName[]) => {
				this.names = names;
				this.last = 0;
			})
			.catch(() => {});

		this.root.id = 'minimap';
		this.root.title = 'M: mappa grande';
		this.root.appendChild(this.canvas);
		document.body.appendChild(this.root);
		this.ctx = this.canvas.getContext('2d')!;
		this.resize();

		window.addEventListener('resize', () => this.resize());
		window.addEventListener('keydown', (ev) => {
			if (ev.code === 'KeyM') this.toggle();
		});
		this.canvas.addEventListener('click', (ev) => {
			if (!this.big) {
				this.toggle();
				return;
			}
			const r = this.canvas.getBoundingClientRect();
			const { e, n } = this.toLV95((ev.clientX - r.left) * this.dpr, (ev.clientY - r.top) * this.dpr);
			if (this.frame.contains(e, n)) {
				this.onTeleport?.(e, n);
				this.toggle();
			}
		});
	}

	get isBig() {
		return this.big;
	}

	toggle() {
		this.big = !this.big;
		this.root.classList.toggle('big', this.big);
		if (this.big && document.pointerLockElement) document.exitPointerLock();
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
		this.last = 0;
	}

	/** Finestra visibile in LV95: centro e metri per pixel del canvas. */
	private view() {
		const { area } = this.frame.meta;
		if (this.big) {
			return {
				ce: (area.e0 + area.e1) / 2,
				cn: (area.n0 + area.n1) / 2,
				mpp: (area.e1 - area.e0) / this.canvas.width,
			};
		}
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
	private drawNames(toPx: (e: number, n: number) => number[], px: number, py: number) {
		const { ctx, canvas } = this;
		const s = this.dpr;
		const W = canvas.width;
		const H = canvas.height;
		const pad = 2 * s;
		const taken: [number, number, number, number][] = [
			[px - 14 * s, py - 14 * s, px + 14 * s, py + 14 * s], // freccia
			[W - 26 * s, 0, W, 26 * s], // nord
			[0, H - 24 * s, 110 * s, H], // scala
		];
		if (this.big) taken.push([W / 2 - 170 * s, 0, W / 2 + 170 * s, 28 * s]);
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
		// ritaglio del mosaico corrispondente alla finestra
		const [x0, y0] = toPx(area.e0, area.n1);
		const [x1, y1] = toPx(area.e1, area.n0);
		ctx.imageSmoothingQuality = 'high';
		ctx.drawImage(this.mosaic, x0, y0, x1 - x0, y1 - y0);

		const { e, n } = this.frame.toLV95(this.camera.position.x, this.camera.position.z);
		const [px, py] = toPx(e, n);
		this.drawNames(toPx, px, py);

		// posizione e cono di vista
		const heading = -this.controls.yaw; // 0 = nord, orario
		const s = this.dpr;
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

		const scaleM = this.big ? 1000 : 500;
		const len = scaleM / v.mpp;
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
		if (this.big) {
			ctx.textAlign = 'center';
			ctx.fillText('Clic per andare in quel punto · M per chiudere', W / 2, 16 * s);
		}
		ctx.shadowBlur = 0;
	}
}
