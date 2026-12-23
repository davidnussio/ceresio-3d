import type { TilesRenderer } from '3d-tiles-renderer';
import {
	BufferAttribute,
	BufferGeometry,
	DoubleSide,
	type IUniform,
	Matrix3,
	Matrix4,
	Mesh,
	MeshStandardMaterial,
	type Object3D,
	type Sphere,
	Vector3,
} from 'three';
import type { Lit } from './atmosphere';
import type { GeoFrame } from './geo';
import { ORTHO_GLSL, type Ortho } from './ortho';
import { SHIFT_RANGE, wallTints } from './wallTint';
import { bareBuildings, buildingKey, FACADE, findWalls, GRID_GLSL, type Wall } from './walls';

/**
 * Edifici a dettaglio completo: i tile swisstopo in streaming, che si caricano solo attorno alla camera
 * (src/tiles.ts). Più lontano gli stessi edifici vengono dal fondale preparato con i dati
 * (src/backdrop.ts), che decide anche quando un tile completo prende il posto della sua versione
 * semplificata: qui `shown` dice se si vede.
 *
 * Di ogni tile tetti e muri sono uniti in un solo mesh (una draw call invece di due), con gli attributi
 * che servono allo shader. Sul tile completo si calcolano la griglia delle finestre (src/walls.ts) e il
 * colore dei muri letto dall'ortofoto (src/wallTint.ts).
 *
 * Memoria: il tile resta in memoria finché la cache dei tile lo tiene, perché serve alle collisioni, ma
 * lascia la GPU quando non è mostrato da RELEASE_SECONDS: three.js lo rimanda da solo se torna visibile.
 */
export const NEAR = 700; // m: entro questa distanza si vede il tile completo, oltre il fondale
export const HYSTERESIS = 60; // m, per non alternare al confine
const IDENTITY = new Matrix4();
const RELEASE_SECONDS = 10; // dopo quanto il tile non mostrato lascia la GPU
const GROUND_BIAS = 0.6; // m: di quanto la lastra a terra viene avvicinata alla camera, per stare davanti al terreno
const TINT_WITHIN = 700; // m: entro questa distanza si allinea l'ortofoto ai tetti e si cerca il colore dei muri
const WALLS_WITHIN = 480; // m: entro questa distanza si prepara la griglia delle finestre; oltre, un pixel copre mezza finestra
const ROOF_UP = 0.3; // una faccia è "tetto" se la normale punta in alto più di così

export interface TileLod {
	scene: Object3D;
	mesh: Mesh; // tutto il tile, tetti e muri
	/** Si vede: da vicino al posto della versione semplificata del fondale. */
	shown: boolean;
	/** Il tile ha una versione nel fondale: è src/backdrop.ts a decidere `shown`. */
	baked: boolean;
	hidden: number; // secondi da quando non è mostrato
	onGpu: boolean; // la geometria è (o sta per essere) sulla GPU
	tint: 'todo' | 'busy' | 'done'; // colore dei muri dall'ortofoto
	walls: Wall[] | null; // muri con la griglia delle finestre (src/walls.ts), solo nei tile vicini
	bare: ReadonlySet<string>; // edifici senza finestre: chiese, torri, mura (src/walls.ts)
	slab: Mesh | null; // lastra a terra che copre il tetto steso sul terreno dall'ortofoto
}

/**
 * Aspetto degli edifici, calcolato nello shader dagli attributi per vertice:
 *  - aLv: coordinata LV95 (m dall'angolo sud-ovest dell'area), per leggere l'ortofoto;
 *  - aInfo: quota della base dell'edificio, altezza, numero casuale per edificio, tetto (1) o muro (0);
 *  - aWall, aCells: griglia delle finestre del muro (src/walls.ts), solo nei tile vicini; dove manca
 *    il muro resta intonaco, come da lontano.
 *  - aTint: colore dei muri letto dall'ortofoto (src/wallTint.ts), solo nei tile vicini e solo per gli
 *    edifici che ne hanno uno; dove manca l'attributo vale zero.
 *  - aShift: di quanto spostare il punto in cui un vertice di tetto legge l'ortofoto, che sugli edifici
 *    non è rettificata (src/wallTint.ts); anche questo solo nei tile vicini.
 *
 * I tetti prendono il colore dalla foto aerea. I muri hanno un intonaco scelto per edificio (quello
 * di aTint se c'è, sfumato verso quello casuale prima della distanza a cui subentra il fondale) e le
 * aperture della griglia, che in lontananza sfumano nel colore medio della facciata.
 *
 * La profondità delle finestre è vera per l'occhio ma non sta nella geometria: dal punto sul muro si
 * segue lo sguardo fino al serramento, incassato di qualche centimetro, poi alla tenda e alla stanza.
 * Allo stesso modo si segue il sole all'indietro: davanzali, cimase, cornicioni e spallette fanno
 * ombra anche dove i modelli di src/facade.ts non ci sono più. `localSun` toglie solo la luce diretta
 * (src/atmosphere.ts), quindi una facciata già in ombra non si scurisce due volte.
 */
const VERTEX_PARS = /* glsl */ `
attribute vec2 aLv;
attribute vec4 aInfo;
attribute vec4 aTint;
attribute vec2 aShift;
attribute vec4 aWall;
attribute vec4 aCells;
uniform float uWallTint;
varying vec2 vLv;
varying vec4 vInfo;
varying vec4 vTint;
varying vec3 vWp;
varying vec2 vAlong;
varying float vU;
flat varying vec3 vWall;
flat varying vec4 vCells;
`;
const VERTEX_MAIN = /* glsl */ `
// la foto disegna i tetti spostati (src/wallTint.ts): si legge lì; lo spostamento sfuma prima del
// fondale, che non lo ha
vLv = aLv + aShift * ( ${SHIFT_RANGE.toFixed(1)} * uWallTint * ( 1.0 - smoothstep( 420.0, 620.0, length( ( modelViewMatrix * vec4( transformed, 1.0 ) ).xyz ) ) ) );
vInfo = aInfo;
vTint = aTint;
vU = aWall.x;
vWall = aWall.yzw;
vCells = aCells;
vWp = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;
// direzione orizzontale lungo il muro, dalla normale della faccia: ricavarla nel fragment shader dalle
// derivate della posizione non funziona da vicino, dove la precisione dei float non basta più
vec3 wallNormal = mat3( modelMatrix ) * objectNormal;
vAlong = normalize( vec2( - wallNormal.z, wallNormal.x ) + vec2( 1e-4, 0.0 ) );
`;
/** Intonaco di un edificio dal suo numero: lo stesso da vicino e nel fondale. */
const PLASTER_GLSL = /* glsl */ `
float bHash( vec2 p ) { return fract( sin( dot( p, vec2( 127.1, 311.7 ) ) ) * 43758.5453 ); }
// intonaci: bianco caldo, crema, ocra, rosa, grigio, giallo (valori sRGB, resi lineari al quadrato)
vec3 bPlaster( float id ) {
	float k = id * 6.0;
	vec3 c = vec3( 0.84, 0.80, 0.71 );
	if ( k > 1.0 ) c = vec3( 0.82, 0.73, 0.56 );
	if ( k > 2.0 ) c = vec3( 0.76, 0.60, 0.40 );
	if ( k > 3.0 ) c = vec3( 0.78, 0.57, 0.48 );
	if ( k > 4.0 ) c = vec3( 0.66, 0.66, 0.64 );
	if ( k > 5.0 ) c = vec3( 0.84, 0.76, 0.52 );
	return c * c;
}
`;
const f = (v: number) => v.toFixed(4);
const { cellW, cellH, center, hw, hh, doorLo, shop, entry } = FACADE;
const FRAGMENT_PARS = /* glsl */ `
#define LOCAL_SUN
varying vec2 vLv;
varying vec4 vInfo;
varying vec4 vTint;
varying vec3 vWp;
varying vec2 vAlong;
varying float vU;
flat varying vec3 vWall;
flat varying vec4 vCells;
uniform float uWallTint;
float localSun = 1.0; // quanta luce diretta arriva oltre le sporgenze della facciata
float bRough = 0.82;
float bGlass = 0.0;
vec2 bTilt = vec2( 0.0 ); // vetri non proprio complanari: ognuno riflette un pezzo di cielo diverso
${ORTHO_GLSL}
${GRID_GLSL}
${PLASTER_GLSL}
// quanto il pixel (largo px, in metri) sta nel rettangolo di mezza misura h centrato nell'origine
float bBox( vec2 p, vec2 h, vec2 px ) {
	vec2 e = clamp( ( h - abs( p ) ) / px + 0.5, 0.0, 1.0 );
	return e.x * e.y;
}
// fascia orizzontale tra due quote
float bBand( float y, float lo, float hi, float px ) { return clamp( ( min( y - lo, hi - y ) ) / px + 0.5, 0.0, 1.0 ); }
// Luce che resta sotto una sporgenza orizzontale a quota ys, larga xs per parte e profonda d.
// l è la direzione del sole nel sistema del muro (lungo, in alto, verso fuori).
float bLedge( vec2 p, float ys, float xs, float d, vec3 l, float soft ) {
	float dy = ys - p.y;
	if ( dy < 0.0 || l.y < 0.02 ) return 1.0;
	float depth = d * l.y / max( l.z, 0.05 );
	float x = abs( p.x + dy * l.x / l.y );
	return smoothstep( depth - soft, depth + soft, dy ) + smoothstep( xs - soft, xs + soft, x ) * ( 1.0 - smoothstep( depth - soft, depth + soft, dy ) );
}
// Stanza dietro il vetro: una scatola in cui lo sguardo (metri lungo il muro e in alto per metro di profondità) trova una parete.
vec3 bRoom( vec2 p, vec2 slope, vec2 half_, float deep, float seed ) {
	vec2 t = ( sign( slope ) * half_ - p ) / ( slope + vec2( 1e-4 ) );
	float hit = min( deep, min( abs( t.x ), abs( t.y ) ) );
	vec3 c = mix( vec3( 0.20, 0.17, 0.13 ), vec3( 0.13, 0.15, 0.17 ), seed );
	if ( hit < deep ) c *= abs( t.y ) < abs( t.x ) ? ( slope.y > 0.0 ? 1.25 : 0.45 ) : 0.8;
	return c * 0.9 * exp( - 0.55 * hit );
}
`;
const FRAGMENT_MAIN = /* glsl */ `
if ( vInfo.w > 0.5 ) {
	diffuseColor.rgb = orthoColor( vLv, 0.5 );
} else {
	// arrotondato: l'interpolazione lo sporca di qualche bit e i numeri casuali che ne derivano cambierebbero a ogni pixel
	float k = floor( vInfo.z * 4096.0 + 0.5 ); // numero dell'edificio
	float id = k / 4096.0;
	float y = vWp.y - vInfo.x - vWall.z; // altezza sopra il pianterreno, che sta più su della base interrata
	float H = vInfo.y - vWall.z;
	vec2 px = max( fwidth( vec2( vU, y ) ), vec2( 1e-4 ) ); // metri per pixel
	float detail = vWall.x > 0.0 ? 1.0 - smoothstep( 0.11, 0.48, max( px.x, px.y ) ) : 0.0;

	vec3 wall = bPlaster( id ) * ( 0.9 + 0.2 * bHash( vec2( id, 3.7 ) ) );
	// colore letto dall'ortofoto, se l'edificio ne ha uno; sfuma prima che subentri il fondale, che non lo ha
	float tinted = step( 0.004, vTint.r + vTint.g + vTint.b ) * uWallTint * ( 1.0 - smoothstep( 420.0, 620.0, length( vViewPosition ) ) );
	wall = mix( wall, pow( vTint.rgb, vec3( 2.2 ) ), tinted );
	wall *= 0.93 + 0.14 * texture2D( uNoise, vec2( vWp.x + vWp.z, vWp.y ) * 0.21 ).r;
	vec3 plain = wall;

	if ( detail > 0.0 ) {
		// muro: colonne, colonna del portone, numero casuale, cima orizzontale (src/walls.ts)
		float code = vWall.y;
		float top = vWall.x;
		float cols = mod( code, 64.0 );
		float doorCol = mod( floor( code / 64.0 ), 64.0 ) - 1.0;
		float key = k + mod( floor( code / 4096.0 ), 2048.0 ) * 4096.0;
		bool crown = code >= 8388608.0;
		bool modern = bModern( k );
		bool rich = bRich( k, H ) && ! ( cols < 0.5 && doorCol > 61.5 ); // chiese, torri e mura restano spoglie
		bool shops = bShops( k, H );
		vec3 stone = vec3( 0.54, 0.515, 0.455 );
		float soft = 0.012 + max( px.x, px.y );

		// sistema del muro: x lungo il muro, y in alto, z verso fuori
		vec2 T = normalize( vAlong );
		vec3 N = vec3( T.y, 0.0, - T.x );
		vec3 V = vWp - cameraPosition;
		vec2 slope = vec2( dot( V.xz, T ), V.y ) / max( abs( dot( V, N ) ), 0.06 * length( V ) ); // spostamento per metro di profondità
		vec3 l = vec3( 0.0, 1.0, 0.0 );
		#if NUM_DIR_LIGHTS > 0
			vec3 sunW = directionalLights[ 0 ].direction * mat3( viewMatrix );
			l = vec3( dot( sunW.xz, T ), sunW.y, dot( sunW, N ) );
		#endif
		vec2 back = l.xy / max( l.z, 0.05 ); // dal muro verso il sole, per metro in fuori

		// intonaco: grana fine, colature sotto la gronda e umidità al piede
		float streak = texture2D( uNoise, vec2( vU * 0.37 + id * 9.0, y * 0.022 ) ).r;
		wall *= 0.965 + 0.07 * texture2D( uNoise, vec2( vU, y ) * 1.9 ).r;
		wall *= 1.0 - 0.17 * smoothstep( 0.45, 0.85, streak ) * ( exp( - max( top - y, 0.0 ) / 1.6 ) + 0.8 * exp( - max( y, 0.0 ) / 1.2 ) );

		// piano terra dei palazzi: bugnato a corsi di 42 cm
		if ( rich && ! shops && H > 11.0 && y < ${f(cellH - 0.14)} ) {
			float course = floor( y / 0.42 );
			vec2 joint = abs( vec2( fract( vU / 0.95 + 0.5 * mod( course, 2.0 ) ) * 0.95 - 0.475, fract( y / 0.42 ) * 0.42 - 0.21 ) );
			float groove = max( 1.0 - bBand( joint.x, -1.0, 0.463, px.x ), 1.0 - bBand( joint.y, -1.0, 0.198, px.y ) );
			wall *= ( 0.95 + 0.1 * bHash( vec2( course, floor( vU / 0.95 + 0.5 * mod( course, 2.0 ) ) ) ) ) * mix( 1.0, 0.62, groove );
		}
		// zoccolo
		wall = mix( wall, mix( wall, vec3( 0.30, 0.285, 0.26 ), 0.7 ), bBand( y, -10.0, modern ? 0.3 : 0.62, px.y ) );
		vec3 c = wall;

		// fasce di pietra e loro ombra
		if ( rich && crown ) {
			c = mix( c, stone, max( bBand( y, ${f(cellH - 0.13)}, ${f(cellH + 0.09)}, px.y ), bBand( y, top - 0.46, top + 1.0, px.y ) ) );
			localSun *= bLedge( vec2( 0.0, y ), ${f(cellH - 0.05)}, 1e3, 0.08, l, soft ) * bLedge( vec2( 0.0, y ), top - 0.12, 1e3, 0.36, l, soft );
			c *= 1.0 - 0.22 * exp( - max( ${f(cellH - 0.13)} - y, 0.0 ) / 0.12 ) * step( y, ${f(cellH - 0.13)} ) - 0.3 * exp( - max( top - 0.46 - y, 0.0 ) / 0.3 ) * step( y, top - 0.46 );
		} else c *= mix( 0.82, 1.0, smoothstep( 0.0, 0.9, top - y ) );

		// cella della griglia
		vec2 cell = vec2( vU / ${f(cellW)}, y / ${f(cellH)} );
		vec2 ci = floor( cell );
		float index = ci.y * cols + ci.x;
		bool valid = ci.x > -0.5 && ci.x < cols - 0.5 && ci.y > -0.5 && ( index < 95.5 ? bValid( index, vCells ) : ci.y * ${f(cellH)} + ${f(FACADE.storey)} < top );
		if ( valid ) {
			vec2 q = ( cell - ci - vec2( 0.5, 0.0 ) ) * vec2( ${f(cellW)}, ${f(cellH)} ) - vec2( 0.0, ${f(center)} );
			float r1 = bCell( ci, key );
			float r2 = fract( r1 * 57.31 + 0.37 );
			float r3 = fract( r1 * 191.7 + 0.71 );
			bool ground = ci.y < 0.5;
			bool isEntry = ground && abs( ci.x - doorCol ) < 0.5;
			bool isShop = ground && shops && ! isEntry;
			bool balcony = bBalcony( ci, k, H );
			bool blind = ! isEntry && ! isShop && ! balcony && r1 < ${f(FACADE.closed)};
			vec3 shutter = modern ? vec3( 0.50, 0.48, 0.43 ) : bShutterColor( k );

			vec2 h = vec2( ${f(hw)}, ${f(hh)} );
			float mid = 0.0;
			float depth = 0.17;
			if ( balcony ) { h.y = ${f((center + hh - doorLo) / 2)}; mid = ${f((hh + doorLo - center) / 2)}; }
			if ( isShop ) { h = vec2( ${f(shop.hw)}, ${f((shop.hi - shop.lo) / 2)} ); mid = ${f((shop.hi + shop.lo) / 2 - center)}; depth = 0.24; }
			if ( isEntry ) { h = vec2( ${f(entry.hw)}, ${f(entry.hi / 2)} ); mid = ${f(entry.hi / 2 - center)}; depth = 0.05; }
			if ( blind ) depth = modern ? 0.10 : 0.02;
			vec2 p = q - vec2( 0.0, mid );

			// attorno all'apertura: cornice, davanzale, cimasa, persiane aperte
			if ( isShop ) {
				c = mix( c, stone, bBox( vec2( p.x, q.y ), vec2( 1.395, ${f(center)} ), px ) );
				c = mix( c, bShopColor( k ), bBand( q.y, ${f(shop.hi - center + 0.05)}, ${f(shop.hi - center + 0.31)}, px.y ) );
				localSun *= bLedge( q, ${f(shop.hi - center)}, 1.39, 0.1, l, soft );
			} else if ( ! modern ) {
				float frame = isEntry ? 0.225 : 0.12;
				c = mix( c, stone, bBox( p - vec2( 0.0, 0.5 * frame ), h + vec2( frame, 0.5 * frame ), px ) );
				localSun *= bLedge( p, h.y + frame, h.x + frame, 0.05, l, soft );
				if ( ! balcony && ! isEntry ) {
					c = mix( c, stone, bBox( p + vec2( 0.0, h.y + 0.04 ), vec2( h.x + 0.18, 0.04 ), px ) );
					localSun *= bLedge( p, - h.y - 0.01, h.x + 0.18, 0.15, l, soft );
					c *= 1.0 - 0.25 * step( p.y, - h.y - 0.08 ) * step( abs( p.x ), h.x + 0.18 ) * exp( min( p.y + h.y + 0.08, 0.0 ) / 0.1 );
					if ( rich ) {
						c = mix( c, stone, max( bBox( p - vec2( 0.0, h.y + 0.14 ), vec2( h.x + 0.14, 0.14 ), px ), bBox( p - vec2( 0.0, h.y + 0.35 ), vec2( h.x + 0.24, 0.08 ), px ) ) );
						localSun *= bLedge( p, h.y + 0.36, h.x + 0.24, 0.19, l, soft );
					}
				}
				if ( bShutters( k ) && ! blind && ! isEntry ) {
					vec2 leaf = vec2( abs( p.x ) - h.x - 0.4175, p.y );
					float on = bBox( leaf, vec2( 0.2825, h.y ), px );
					float slats = fract( p.y / 0.085 );
					float louver = bBox( vec2( leaf.x, abs( leaf.y ) - 0.5 * h.y ), vec2( 0.2275, 0.5 * h.y - 0.06 ), px ) * ( 1.0 - smoothstep( 0.02, 0.05, px.y ) );
					// l'ombra del battente, che sta a 8 cm dal muro
					vec2 shade = p + back * 0.08;
					localSun *= 1.0 - bBox( vec2( abs( shade.x ) - h.x - 0.4175, shade.y ), vec2( 0.2825, h.y ), vec2( soft ) ) * ( 1.0 - on );
					c = mix( c, shutter * mix( 0.92, mix( 1.0, 0.4, slats ), louver ), on );
				}
			} else c = mix( c, vec3( 0.42 ), bBox( p + vec2( 0.0, h.y + 0.02 ), vec2( h.x + 0.05, 0.02 ), px ) );

			float opening = bBox( p, h, px );
			if ( opening > 0.0 ) {
				// dallo spigolo del muro al serramento: o si arriva in fondo o si incontra una spalletta
				vec2 pd = p + slope * depth;
				float reach = bBox( pd, h, px );
				vec2 t = ( sign( slope ) * h - p ) / ( slope + vec2( 1e-4 ) );
				bool flatSide = abs( t.y ) < abs( t.x ); // davanzale o architrave
				float at = min( min( abs( t.x ), abs( t.y ) ), depth );
				vec3 reveal = ( modern ? wall : mix( wall, stone, flatSide ? 0.8 : 0.15 ) ) * ( flatSide ? ( slope.y < 0.0 ? 0.95 : 0.42 ) : 0.68 ) * mix( 1.0, 0.7, at / depth );
				vec2 lit = mix( p + slope * at, pd, reach ) + back * mix( at, depth, reach );
				float sunIn = bBox( lit, h, vec2( soft ) );

				vec3 inner;
				float glass = 0.0;
				if ( isEntry ) {
					vec2 panel = abs( vec2( abs( p.x ) - 0.36, mod( p.y + 0.35, 0.72 ) - 0.36 ) );
					inner = p.y > 0.86 ? vec3( 0.02 ) : vec3( 0.125, 0.052, 0.022 ) * mix( 0.65, 1.0, bBox( panel, vec2( 0.25, 0.29 ), px * 2.0 ) );
				} else if ( blind ) {
					float rib = modern ? fract( pd.y / 0.05 ) : fract( p.y / 0.085 );
					inner = shutter * mix( 0.72, mix( 1.0, modern ? 0.72 : 0.4, rib ), 1.0 - smoothstep( 0.02, 0.05, px.y ) );
				} else {
					// serramento
					float edge = isShop ? 0.05 : 0.06;
					float bars = 1.0 - bBox( pd, h - edge, px );
					bars = max( bars, isShop ? bBox( vec2( abs( pd.x ) - h.x / 3.0, pd.y ), vec2( 0.02, h.y ), px ) : bBox( pd, vec2( 0.05, h.y ), px ) );
					vec3 frameColor = isShop ? vec3( 0.045 ) : modern ? vec3( 0.10, 0.10, 0.105 ) : mod( k + 0.5, 6.0 ) < 1.0 ? vec3( 0.14, 0.07, 0.035 ) : vec3( 0.72, 0.71, 0.67 );
					// stanza, poi tende: ai lati con le pieghe, un velo intero, o una tenda a rullo a metà
					vec2 room = isShop ? vec2( 1.4, 1.5 ) : vec2( 1.7, 1.35 );
					inner = bRoom( pd + slope * 0.1, slope, max( room, h + 0.05 ), isShop ? 5.0 : 3.6, r3 ) * ( isShop ? 2.6 : 1.0 );
					if ( ! isShop ) {
						vec2 pc = pd + slope * 0.12;
						float folds = 0.78 + 0.22 * sin( pc.x * 62.0 + 3.0 * sin( pc.x * 9.0 + r2 * 20.0 ) );
						float cloth = r2 < 0.42 ? smoothstep( 0.0, 0.02, abs( pc.x ) - h.x * ( 0.3 + 0.5 * r3 ) ) : r2 < 0.62 ? 0.8 : r2 < 0.75 ? smoothstep( 0.0, 0.01, pc.y + h.y * ( 1.2 * r3 - 0.7 ) ) : 0.0;
						vec3 fabric = mix( vec3( 0.50, 0.47, 0.41 ), vec3( 0.42, 0.36, 0.27 ), step( 0.7, r3 ) ) * mix( folds, 1.0, step( 0.62, r2 ) );
						inner = mix( inner, fabric * 0.62, cloth * 0.92 );
					}
					glass = 1.0 - bars;
					bTilt = ( vec2( fract( r1 * 83.0 + step( 0.0, pd.x ) * 0.43 ), fract( r1 * 37.0 + step( 0.0, pd.x ) * 0.19 ) ) - 0.5 ) * 0.035;
					inner = mix( inner, frameColor, bars );
					// il telaio sporge dal vetro: lungo il bordo resta un filo d'ombra
					inner *= mix( 0.6, 1.0, smoothstep( 0.0, 0.05, min( h.x - edge - abs( pd.x ), h.y - edge - pd.y ) + bars ) );
				}
				c = mix( c, mix( reveal, inner, reach ), opening );
				localSun = mix( localSun, sunIn, opening );
				bGlass = opening * reach * glass * detail;
				bTilt *= bGlass;
			}
		}
		plain = mix( plain, vec3( 0.16, 0.18, 0.20 ), 0.2 );
		wall = mix( plain, c, detail );
		localSun = mix( 1.0, localSun, detail );
	} else wall = mix( plain, vec3( 0.16, 0.18, 0.20 ), 0.2 ); // da lontano resta il colore medio della facciata
	// verso il piede un po' più scuro: lì la luce del cielo arriva meno
	diffuseColor.rgb = wall * mix( 0.8, 1.0, smoothstep( 0.0, 3.0, y ) );
	bRough = mix( 0.9, 0.05, bGlass );
}
`;

/**
 * Gli stessi edifici nel fondale (src/backdrop.ts): un vertice sono sei numeri a 16 bit, la posizione
 * più `aFar` = base e altezza dell'edificio (nelle unità del mesh, come la posizione) e il numero
 * dell'intonaco per due, più uno sui tetti. La coordinata LV95 si ricava dalla posizione. Il colore è
 * quello che lo shader qui sopra dà a un muro lontano: stesso intonaco, niente aperture.
 * `uRise` fa salire dal terreno un km² arrivato a scena già visibile, invece di farlo comparire.
 */
const BACKDROP_VERTEX_PARS = /* glsl */ `
attribute vec3 aFar;
uniform vec3 uLvE;
uniform vec3 uLvN;
uniform float uRise;
varying vec2 vLv;
varying vec4 vInfo;
varying vec3 vWp;
`;
const BACKDROP_VERTEX_MAIN = /* glsl */ `
transformed.y = mix( aFar.x, transformed.y, uRise );
vWp = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;
vLv = vec2( dot( uLvE.xy, vWp.xz ) + uLvE.z, dot( uLvN.xy, vWp.xz ) + uLvN.z );
vInfo = vec4( modelMatrix[ 1 ][ 1 ] * aFar.x + modelMatrix[ 3 ][ 1 ], modelMatrix[ 1 ][ 1 ] * aFar.y, floor( aFar.z * 0.5 ) / 4096.0, mod( aFar.z, 2.0 ) );
`;
const BACKDROP_FRAGMENT_PARS = /* glsl */ `
varying vec2 vLv;
varying vec4 vInfo;
varying vec3 vWp;
${ORTHO_GLSL}
${PLASTER_GLSL}
`;
const BACKDROP_FRAGMENT_MAIN = /* glsl */ `
if ( vInfo.w > 0.5 ) {
	diffuseColor.rgb = orthoColor( vLv, 0.5 );
} else {
	float id = floor( vInfo.z * 4096.0 + 0.5 ) / 4096.0;
	vec3 wall = bPlaster( id ) * ( 0.9 + 0.2 * bHash( vec2( id, 3.7 ) ) );
	wall *= 0.93 + 0.14 * texture2D( uNoise, vec2( vWp.x + vWp.z, vWp.y ) * 0.21 ).r;
	wall = mix( wall, vec3( 0.16, 0.18, 0.20 ), 0.2 );
	diffuseColor.rgb = wall * mix( 0.8, 1.0, smoothstep( 0.0, 3.0, vWp.y - vInfo.x ) );
}
`;

/**
 * Materiale di un livello del fondale. Tutti condividono lo stesso programma: `rise` è l'uniform
 * con cui un km² appena arrivato sale dal terreno (1 = edifici alla loro altezza).
 */
export function backdropMaterial(lit: Lit, ortho: Ortho, frame: GeoFrame, rise: IUniform<number>) {
	// LV95 dall'angolo sud-ovest dell'area, come funzione affine di x e z della scena
	const { area } = frame.meta;
	const o = frame.toLV95(0, 0);
	const x = frame.toLV95(1, 0);
	const z = frame.toLV95(0, 1);
	const uLvE = { value: new Vector3(x.e - o.e, z.e - o.e, o.e - area.e0) };
	const uLvN = { value: new Vector3(x.n - o.n, z.n - o.n, o.n - area.n0) };
	return lit(new MeshStandardMaterial({ roughness: 0.9, metalness: 0, side: DoubleSide, flatShading: true }), 'building-backdrop', (shader) => {
		Object.assign(shader.uniforms, ortho.uniforms, { uLvE, uLvN, uRise: rise });
		shader.vertexShader = shader.vertexShader
			.replace('#include <common>', `#include <common>${BACKDROP_VERTEX_PARS}`)
			.replace('#include <begin_vertex>', `#include <begin_vertex>${BACKDROP_VERTEX_MAIN}`);
		shader.fragmentShader = shader.fragmentShader
			.replace('#include <common>', `#include <common>${BACKDROP_FRAGMENT_PARS}`)
			.replace('#include <color_fragment>', BACKDROP_FRAGMENT_MAIN)
			.replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = vInfo.w > 0.5 ? 0.82 : 0.9;');
	});
}

/** Normali a 8 bit per componente: 3 byte per vertice invece di 12, in memoria e sulla GPU. */
function packNormals(normals: ArrayLike<number>): BufferAttribute {
	const out = new Int8Array(normals.length);
	for (let i = 0; i < out.length; i++) out[i] = Math.round(normals[i] * 127);
	return new BufferAttribute(out, 3, true);
}

/** Dopo l'invio alla GPU la copia in memoria dei livelli semplificati non serve più. */
function freeAfterUpload(this: BufferAttribute) {
	(this as { array: unknown }).array = null;
}

export class BuildingLod {
	private tiles: TilesRenderer;
	private frame: GeoFrame;
	private stats = { prepared: 0, prepareMs: 0, walls: 0, wallsMs: 0 };
	private material: MeshStandardMaterial;
	private ground: MeshStandardMaterial;
	private tinting = false; // un tile alla volta: ognuno scarica qualche immagine
	/** 1: tetti letti nel punto corretto e muri con il colore dell'ortofoto, dove ci sono; 0: come senza src/wallTint.ts. */
	readonly wallTint = { value: 1 };

	constructor(tiles: TilesRenderer, frame: GeoFrame, lit: Lit, ortho: Ortho) {
		this.tiles = tiles;
		this.frame = frame;

		// Un solo materiale per tutti gli edifici. Il TilesRenderer chiama dispose() sui materiali
		// dei tile che scarica: qui non deve fare nulla, o lo shader verrebbe ricompilato ogni volta.
		this.material = lit(new MeshStandardMaterial({ roughness: 0.82, metalness: 0, side: DoubleSide }), 'building', (shader) => {
			Object.assign(shader.uniforms, ortho.uniforms, { uWallTint: this.wallTint });
			shader.vertexShader = shader.vertexShader
				.replace('#include <common>', `#include <common>${VERTEX_PARS}`)
				.replace('#include <begin_vertex>', `#include <begin_vertex>${VERTEX_MAIN}`);
			shader.fragmentShader = shader.fragmentShader
				.replace('#include <common>', `#include <common>${FRAGMENT_PARS}`)
				.replace('#include <color_fragment>', FRAGMENT_MAIN)
				.replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = bRough;')
				.replace(
					'#include <normal_fragment_maps>',
					'#include <normal_fragment_maps>\nnormal = normalize( normal + mat3( viewMatrix ) * vec3( vAlong.x * bTilt.x, bTilt.y, vAlong.y * bTilt.x ) );',
				)
				// doppio vetro: riflette un po' più di una superficie sola
				.replace(
					'#include <lights_physical_fragment>',
					'#include <lights_physical_fragment>\nmaterial.specularColorBlended = mix( material.specularColorBlended, vec3( 0.20 ), bGlass );',
				);
		});
		this.material.dispose = () => {};

		// Lastre a terra (src/wallTint.ts): un colore per vertice e una grana, come un selciato.
		this.ground = lit(new MeshStandardMaterial({ roughness: 0.95, metalness: 0, side: DoubleSide }), 'building-ground', (shader) => {
			shader.uniforms.uNoise = ortho.uniforms.uNoise;
			shader.vertexShader = shader.vertexShader
				.replace('#include <common>', '#include <common>\nattribute vec3 aGround;\nvarying vec3 vGround;\nvarying vec3 vGroundWp;')
				.replace(
					'#include <begin_vertex>',
					'#include <begin_vertex>\nvGround = aGround;\nvGroundWp = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;',
				)
				// Lungo il raggio verso la camera: sullo schermo resta dov'è ma vince sul terreno, che tra
				// un punto e l'altro della griglia può stare qualche decimetro sopra la lastra.
				.replace(
					'#include <project_vertex>',
					`#include <project_vertex>
mvPosition.xyz *= 1.0 - min( 0.5, ${GROUND_BIAS.toFixed(2)} / length( mvPosition.xyz ) );
gl_Position = projectionMatrix * mvPosition;`,
				);
			shader.fragmentShader = shader.fragmentShader
				.replace('#include <common>', '#include <common>\nvarying vec3 vGround;\nvarying vec3 vGroundWp;\nuniform sampler2D uNoise;')
				.replace(
					'#include <color_fragment>',
					'diffuseColor.rgb = pow( vGround, vec3( 2.2 ) ) * ( 0.85 + 0.3 * texture2D( uNoise, vGroundWp.xz * 0.21 ).r );',
				);
		});
		this.ground.dispose = () => {};
	}

	/**
	 * Da chiamare su `load-model`: unisce tetti e muri in un solo mesh (una draw call
	 * per tile invece di due) e gli dà gli attributi per lo shader.
	 * `toScene` porta dal sistema del tile a quello della scena.
	 */
	prepare(scene: Object3D, toScene: Matrix4) {
		const t0 = performance.now();
		this.preparePart(scene, toScene);
		this.stats.prepared++;
		this.stats.prepareMs += performance.now() - t0;
	}

	private preparePart(scene: Object3D, toScene: Matrix4) {
		scene.updateMatrixWorld(true);
		const sceneInv = scene.matrixWorld.clone().invert();
		const parts: { mesh: Mesh; rel: Matrix4 }[] = [];
		scene.traverse((o) => {
			if (!(o instanceof Mesh) || !o.geometry.attributes.position) return;
			parts.push({ mesh: o, rel: new Matrix4().multiplyMatrices(sceneInv, o.matrixWorld) });
		});
		if (!parts.length) return;

		let vCount = 0;
		let iCount = 0;
		for (const { mesh } of parts) {
			const g = mesh.geometry;
			vCount += g.attributes.position.count;
			iCount += g.index ? g.index.count : g.attributes.position.count;
		}
		const pos = new Float32Array(vCount * 3);
		const nor = new Float32Array(vCount * 3);
		const batch = new Float32Array(vCount);
		const idx = new Uint32Array(iCount);
		const hasNormals = parts.every(({ mesh }) => mesh.geometry.attributes.normal);

		// "alto" nel sistema del tile: direzione che `toScene * matrixWorld` porta su +y
		const toWorld = new Matrix4().multiplyMatrices(toScene, scene.matrixWorld);
		const up = new Vector3(0, 1, 0).transformDirection(toWorld.clone().invert());

		const p = new Vector3();
		const n = new Vector3();
		const nm = new Matrix3();
		let vo = 0;
		let io = 0;
		for (const { mesh, rel } of parts) {
			const g = mesh.geometry;
			const gp = g.attributes.position;
			const gn = g.attributes.normal;
			const gb = g.attributes._batchid;
			nm.getNormalMatrix(rel);
			const identity = rel.equals(IDENTITY);
			const plain = (a: typeof gp) => !('isInterleavedBufferAttribute' in a) && !a.normalized && a.array instanceof Float32Array;
			if (identity && plain(gp)) pos.set(gp.array as Float32Array, vo * 3);
			else
				for (let v = 0; v < gp.count; v++) {
					p.fromBufferAttribute(gp, v).applyMatrix4(rel);
					const o = (vo + v) * 3;
					pos[o] = p.x;
					pos[o + 1] = p.y;
					pos[o + 2] = p.z;
				}
			if (gn) {
				if (identity && plain(gn)) nor.set(gn.array as Float32Array, vo * 3);
				else
					for (let v = 0; v < gn.count; v++) {
						n.fromBufferAttribute(gn, v).applyMatrix3(nm).normalize();
						const o = (vo + v) * 3;
						nor[o] = n.x;
						nor[o + 1] = n.y;
						nor[o + 2] = n.z;
					}
			}
			if (gb) for (let v = 0; v < gp.count; v++) batch[vo + v] = gb.getX(v);
			const count = g.index ? g.index.count : gp.count;
			if (g.index) {
				const src = g.index.array;
				for (let i = 0; i < count; i++) idx[io + i] = vo + src[i];
			} else for (let i = 0; i < count; i++) idx[io + i] = vo + i;
			vo += gp.count;
			io += count;
			mesh.removeFromParent();
			g.dispose();
			(Array.isArray(mesh.material) ? mesh.material : [mesh.material]).forEach((m) => m.dispose());
		}

		const geom = new BufferGeometry();
		geom.setAttribute('position', new BufferAttribute(pos, 3));
		geom.setIndex(new BufferAttribute(idx, 1));
		if (hasNormals) geom.setAttribute('normal', new BufferAttribute(nor, 3));
		else {
			geom.computeVertexNormals();
			nor.set(geom.attributes.normal.array as Float32Array);
		}

		// Attributi per lo shader. Ogni edificio ha il suo numero (_BATCHID): se ne ricavano
		// la quota della base e l'altezza, più un numero casuale stabile per l'intonaco.
		const { area } = this.frame.meta;
		const lv = new Float32Array(vCount * 2);
		const info = new Float32Array(vCount * 4);
		const range = new Map<number, { min: number; max: number }>();
		const te = toWorld.elements;
		for (let v = 0; v < vCount; v++) {
			const x = pos[v * 3];
			const y = pos[v * 3 + 1];
			const z = pos[v * 3 + 2];
			const wx = te[0] * x + te[4] * y + te[8] * z + te[12];
			const wy = te[1] * x + te[5] * y + te[9] * z + te[13];
			const wz = te[2] * x + te[6] * y + te[10] * z + te[14];
			const { e, n: north } = this.frame.toLV95(wx, wz);
			lv[v * 2] = e - area.e0;
			lv[v * 2 + 1] = north - area.n0;
			info[v * 4] = wy;
			const r = range.get(batch[v]);
			if (!r) range.set(batch[v], { min: wy, max: wy });
			else {
				if (wy < r.min) r.min = wy;
				if (wy > r.max) r.max = wy;
			}
		}
		const seed = te[12] * 0.013 + te[14] * 0.029;
		const bareIds = bareBuildings((scene as Object3D & { batchTable?: Parameters<typeof bareBuildings>[0] }).batchTable);
		const bare = new Set<string>();
		for (let v = 0; v < vCount; v++) {
			const r = range.get(batch[v])!;
			const h = Math.sin(batch[v] * 12.9898 + seed) * 43758.5453;
			info[v * 4] = r.min;
			info[v * 4 + 1] = r.max - r.min;
			info[v * 4 + 2] = h - Math.floor(h);
			// compresso da Draco, il numero arriva come 10,0007 o 0,9993
			if (bareIds.delete(Math.round(batch[v]))) bare.add(buildingKey(Math.floor(info[v * 4 + 2] * 4096 + 0.5), info[v * 4]));
			info[v * 4 + 3] = nor[v * 3] * up.x + nor[v * 3 + 1] * up.y + nor[v * 3 + 2] * up.z > ROOF_UP ? 1 : 0;
		}
		geom.setAttribute('aLv', new BufferAttribute(lv, 2));
		geom.setAttribute('aInfo', new BufferAttribute(info, 4));
		geom.setAttribute('normal', packNormals(nor));
		geom.computeBoundingSphere();
		const mesh = new Mesh(geom, this.material);
		mesh.name = 'buildings';
		mesh.castShadow = mesh.receiveShadow = true;
		// finché non si sa se tocca a lui o al fondale, il tile non si vede
		mesh.visible = false;
		scene.add(mesh);
		mesh.updateMatrixWorld();

		scene.userData.lod = {
			scene,
			mesh,
			shown: false,
			baked: false,
			hidden: 0,
			onGpu: false,
			tint: 'todo',
			walls: null,
			bare,
			slab: null,
		} satisfies TileLod;
	}

	/** Stima lo spostamento dell'ortofoto sugli edifici di un tile e gli aggiunge la correzione dei tetti e il colore dei muri. */
	private async tint(t: TileLod) {
		this.tinting = true;
		t.tint = 'busy';
		try {
			const mesh = t.mesh;
			mesh.updateWorldMatrix(true, false); // un tile appena arrivato non è ancora stato disegnato
			const { colors, shift, ground } = await wallTints(mesh.geometry, mesh.matrixWorld, this.frame);
			// se nel frattempo il tile è stato scaricato gli attributi vanno persi con lui
			if (colors) mesh.geometry.setAttribute('aTint', new BufferAttribute(colors, 4, true));
			if (shift) mesh.geometry.setAttribute('aShift', new BufferAttribute(shift, 2, true));
			if (ground) {
				const geom = new BufferGeometry();
				geom.setAttribute('position', new BufferAttribute(ground.position, 3));
				geom.setAttribute('aGround', new BufferAttribute(ground.color, 3, true));
				geom.computeVertexNormals();
				geom.computeBoundingSphere();
				for (const attribute of Object.values(geom.attributes)) (attribute as BufferAttribute).onUpload(freeAfterUpload);
				const slab = new Mesh(geom, this.ground);
				slab.name = 'buildings_ground';
				slab.userData.noCollide = true;
				slab.receiveShadow = true;
				slab.visible = false;
				t.scene.add(slab);
				slab.updateMatrixWorld();
				t.slab = slab;
			}
		} catch (err) {
			console.warn('Colore dei muri non calcolato', err);
		} finally {
			t.tint = 'done';
			this.tinting = false;
		}
	}

	/** Trova i muri di un tile e la griglia delle loro finestre. */
	private findWalls(t: TileLod) {
		const t0 = performance.now();
		const mesh = t.mesh;
		mesh.updateWorldMatrix(true, false); // un tile appena arrivato non è ancora stato disegnato
		t.walls = findWalls(mesh, (x, z) => this.frame.groundY(x, z), t.bare);
		this.stats.walls++;
		this.stats.wallsMs += performance.now() - t0;
	}

	/** Tile vicini che aspettano ancora la griglia delle finestre. */
	pendingWalls = 0;
	private wallQueue: { t: TileLod; d: number }[] = [];

	/**
	 * Mostra i tile a cui tocca, prepara finestre e colore dei muri dei più vicini e libera dalla GPU
	 * quelli nascosti da un po'. Per i tile del fondale `shown` l'ha già deciso src/backdrop.ts.
	 * `wallsMs`: tempo per le griglie delle finestre in questo frame (una si prepara comunque).
	 */
	update(cameraPos: Vector3, dt = 1 / 60, wallsMs = 0) {
		let changed = false;
		let toTint: TileLod | undefined;
		let toTintD = TINT_WITHIN;
		const queue = this.wallQueue;
		queue.length = 0;
		for (const scene of this.tiles.group.children) {
			const t = scene.userData.lod as TileLod | undefined;
			const sphere = scene.userData.sphere as Sphere | undefined;
			if (!t || !sphere) continue;
			const d = Math.max(0, sphere.center.distanceTo(cameraPos) - sphere.radius);
			// un tile che il fondale non conosce (dati swisstopo più nuovi del fondale) si regola da solo
			if (!t.baked) t.shown = d < NEAR + (t.shown ? HYSTERESIS : -HYSTERESIS);
			if (t.mesh.visible !== t.shown) changed = true;
			t.mesh.visible = t.shown;
			if (t.slab) t.slab.visible = t.shown && this.wallTint.value > 0;
			if (t.tint === 'todo' && d < toTintD) {
				toTint = t;
				toTintD = d;
			}
			if (!t.walls && d < WALLS_WITHIN) queue.push({ t, d });

			// il tile non mostrato lascia la GPU; i dati restano qui per collisioni e ritorno
			if (t.shown) {
				t.hidden = 0;
				t.onGpu = true;
			} else if (t.onGpu && (t.hidden += dt) > RELEASE_SECONDS) {
				t.mesh.geometry.dispose();
				t.onGpu = false;
			}
		}

		// prima i più vicini
		if (queue.length > 1) queue.sort((a, b) => a.d - b.d);
		const start = performance.now();
		let done = 0;
		for (const { t } of queue) {
			if (done && performance.now() - start > wallsMs) break;
			this.findWalls(t);
			done++;
		}
		this.pendingWalls = queue.length - done;
		if (toTint && !this.tinting) void this.tint(toTint);
		return changed;
	}
}
