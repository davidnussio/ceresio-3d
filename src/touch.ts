/**
 * Controlli per schermi touch:
 *   joystick in basso a sinistra = muoversi (analogico: poco spinto, piano)
 *   un dito sulla scena = guardarsi intorno · due dita = pizzico
 *   ▲ ▼ in basso a destra = salire e scendere (a piedi: ▲ salta)
 *   ☰ in alto a sinistra = menu con luoghi, mappa, percorso, modalità
 *
 * I pulsanti riusano i comandi da tastiera: un elemento con `data-key="KeyP"` preme quel tasto.
 */

export interface TouchActions {
	/** Un dito trascinato sulla scena, in pixel CSS. */
	look(dx: number, dy: number): void;
	/** Due dita: rapporto tra la distanza attuale e la precedente (> 1 = si allontanano). */
	pinch(factor: number): void;
	/** Il joystick esce dalla zona morta. */
	moveStart(): void;
}

export interface MenuItem {
	label: string;
	action: () => void;
}

const DEAD_ZONE = 0.12;
const RESPONSE = 1.6; // > 1: più precisione con il joystick poco spinto
const CLICK_SLOP = 10; // px: oltre, il gesto è un trascinamento e il tocco non vale come clic

/** Schermo principalmente touch (smartphone, tablet). */
export const isTouchDevice = () => matchMedia('(pointer: coarse)').matches;

/** Preme e rilascia un tasto. */
export function pressKey(code: string) {
	window.dispatchEvent(new KeyboardEvent('keydown', { code, bubbles: true }));
	window.dispatchEvent(new KeyboardEvent('keyup', { code, bubbles: true }));
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string, parent: HTMLElement, text = '') => {
	const node = document.createElement(tag);
	node.className = className;
	node.textContent = text;
	parent.appendChild(node);
	return node;
};

export class TouchControls {
	/** Joystick: x = destra, y = avanti, da -1 a 1. */
	readonly move = { x: 0, y: 0 };
	/** Pulsanti ▲ ▼: 1, 0 o -1. */
	vertical = 0;
	active = false;

	private root: HTMLElement;
	private knob: HTMLElement;
	private menu: HTMLElement;
	private onEnable: (() => void)[] = [];

	constructor(
		private canvas: HTMLElement,
		private actions: TouchActions,
	) {
		this.root = el('div', 'touch-ui', document.body);
		const stick = el('div', 'touch-stick', this.root);
		this.knob = el('div', 'touch-knob', stick);
		const updown = el('div', 'touch-updown', this.root);
		const up = el('button', '', updown, '▲');
		const down = el('button', '', updown, '▼');
		const toggle = el('button', 'touch-menu-toggle', this.root, '☰');
		toggle.setAttribute('aria-label', 'Menu');
		this.menu = el('div', 'touch-menu', this.root);

		this.setupStick(stick);
		this.setupHold(up, 1);
		this.setupHold(down, -1);
		this.setupCanvas();
		toggle.addEventListener('click', () => this.menu.classList.toggle('open'));

		// pulsanti che premono un tasto, ovunque nella pagina (anche nei pannelli ricostruiti)
		document.addEventListener('click', (e) => {
			const button = (e.target as HTMLElement).closest<HTMLElement>('[data-key]');
			if (button?.dataset.key) pressKey(button.dataset.key);
		});

		if (isTouchDevice()) this.enable();
		// computer con schermo touch: si attiva al primo tocco
		window.addEventListener('pointerdown', (e) => e.pointerType === 'touch' && this.enable(), { capture: true });
	}

	/** Chiamata alla prima attivazione (subito, se è già attivo). */
	whenEnabled(fn: () => void) {
		if (this.active) fn();
		else this.onEnable.push(fn);
	}

	setMenu(items: MenuItem[]) {
		this.menu.replaceChildren();
		for (const item of items) {
			const b = el('button', '', this.menu, item.label);
			b.addEventListener('click', () => {
				this.menu.classList.remove('open');
				item.action();
			});
		}
	}

	private enable() {
		if (this.active) return;
		this.active = true;
		document.body.classList.add('touch');
		for (const fn of this.onEnable.splice(0)) fn();
	}

	private setupStick(stick: HTMLElement) {
		let id: number | null = null;
		const update = (e: PointerEvent) => {
			const r = stick.getBoundingClientRect();
			const radius = r.width / 2;
			let dx = (e.clientX - (r.left + radius)) / radius;
			let dy = (e.clientY - (r.top + radius)) / radius;
			const len = Math.hypot(dx, dy);
			if (len > 1) {
				dx /= len;
				dy /= len;
			}
			this.knob.style.transform = `translate(${dx * radius * 0.6}px, ${dy * radius * 0.6}px)`;
			const was = this.move.x !== 0 || this.move.y !== 0;
			const m = len < DEAD_ZONE ? 0 : ((Math.min(len, 1) - DEAD_ZONE) / (1 - DEAD_ZONE)) ** RESPONSE;
			const k = len > 0 ? m / Math.min(len, 1) : 0;
			this.move.x = dx * k;
			this.move.y = -dy * k;
			if (!was && m > 0) this.actions.moveStart();
		};
		const release = (e: PointerEvent) => {
			if (e.pointerId !== id) return;
			id = null;
			this.move.x = this.move.y = 0;
			this.knob.style.transform = '';
			stick.classList.remove('held');
		};
		stick.addEventListener('pointerdown', (e) => {
			if (id !== null) return;
			id = e.pointerId;
			stick.setPointerCapture(id);
			stick.classList.add('held');
			update(e);
		});
		stick.addEventListener('pointermove', (e) => e.pointerId === id && update(e));
		stick.addEventListener('pointerup', release);
		stick.addEventListener('pointercancel', release);
	}

	private setupHold(button: HTMLElement, value: number) {
		const release = () => {
			if (this.vertical === value) this.vertical = 0;
			button.classList.remove('held');
		};
		button.addEventListener('pointerdown', (e) => {
			button.setPointerCapture(e.pointerId);
			button.classList.add('held');
			this.vertical = value;
		});
		button.addEventListener('pointerup', release);
		button.addEventListener('pointercancel', release);
		button.addEventListener('contextmenu', (e) => e.preventDefault());
	}

	/** Un dito guarda, due dita pizzicano. Un trascinamento non vale come clic. */
	private setupCanvas() {
		const points = new Map<number, { x: number; y: number }>();
		let spread = 0;
		let moved = 0;
		const distance = () => {
			const [a, b] = [...points.values()];
			return Math.hypot(a.x - b.x, a.y - b.y);
		};
		this.canvas.addEventListener('pointerdown', (e) => {
			if (e.pointerType !== 'touch') return;
			this.menu.classList.remove('open');
			this.canvas.setPointerCapture(e.pointerId);
			points.set(e.pointerId, { x: e.clientX, y: e.clientY });
			if (points.size === 1) moved = 0;
			if (points.size === 2) spread = distance();
		});
		this.canvas.addEventListener('pointermove', (e) => {
			const p = points.get(e.pointerId);
			if (!p) return;
			const dx = e.clientX - p.x;
			const dy = e.clientY - p.y;
			p.x = e.clientX;
			p.y = e.clientY;
			moved += Math.abs(dx) + Math.abs(dy);
			if (points.size === 1) this.actions.look(dx, dy);
			else if (points.size === 2) {
				const d = distance();
				if (spread > 0 && d > 0) this.actions.pinch(d / spread);
				spread = d;
				moved = Infinity;
			}
		});
		const release = (e: PointerEvent) => {
			if (!points.delete(e.pointerId)) return;
			spread = 0;
			if (points.size === 0 && moved > CLICK_SLOP) {
				// il clic che segue un trascinamento non deve aggiungere punti o spostare la camera
				const stop = (ev: Event) => ev.stopImmediatePropagation();
				window.addEventListener('click', stop, { capture: true, once: true });
				setTimeout(() => window.removeEventListener('click', stop, { capture: true }), 400);
			}
		};
		this.canvas.addEventListener('pointerup', release);
		this.canvas.addEventListener('pointercancel', release);
	}
}
