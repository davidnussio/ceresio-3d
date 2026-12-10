# Lugano 3D

Navigatore 3D di Lugano con three.js e dati swisstopo.

- **Terreno**: swissALTI3D 2 m (ricampionato a 4 m), area 8 × 7 km in LV95 (E 2714–2722, N 1092–1099)
- **Ortofoto**: SWISSIMAGE via WMS, 1024 px per km²
- **Toponimi**: swissNAMES3D via API geo.admin.ch (paesi, quartieri, vette con quota, lago, fiumi, valli)
- **Edifici**: swissBUILDINGS3D come 3D Tiles da `3d.geo.admin.ch`, caricati in streaming
- **Minimappa**: ortofoto con posizione, cono di vista e toponimi swissNAMES3D, in basso a destra
- **Lago**: superficie d'acqua con riflessi in tempo reale, increspature animate e riflesso del sole

## Avvio

```bash
pnpm install
pnpm prepare-data   # scarica e prepara terreno, ortofoto, toponimi e griglia REFRAME (~35 MB in public/data)
pnpm dev
```

`pnpm prepare-data -- --force` rigenera tutto. Area, passo della griglia e risoluzione dell'ortofoto
sono in cima a `scripts/prepare-data.mjs`.

## Comandi

| Tasto | Azione |
| --- | --- |
| Clic | cattura il mouse (Esc per liberarlo) |
| Trascina | guarda intorno senza catturare |
| W A S D / frecce | muoviti |
| Spazio · E / Q · C | sali / scendi (in modalità cammina Spazio salta) |
| Shift | veloce |
| Rotella | velocità di volo |
| G | volo / cammina |
| N | collisione con gli edifici sì / no |
| B | mostra / nascondi edifici |
| 1 – 5 | punti di interesse |
| P | disegna un percorso dall'alto e fallo percorrere alla camera |
| M | mappa grande: clic per spostarti in quel punto |
| H | mostra / nascondi aiuto |

## Note tecniche

- La scena usa un sistema locale est-alto-sud centrato sull'area. LV95 → WGS84 passa per una griglia
  di 1 km calcolata con il servizio REFRAME di swisstopo e interpolata, così terreno e 3D Tiles (ECEF)
  combaciano.
- I 3D Tiles di geo.admin.ch hanno la quota LN02 al posto di quella ellissoidica: il gruppo degli
  edifici è alzato dell'ondulazione del geoide (circa 50.4 m a Lugano).
- Collisione con gli edifici: BVH (three-mesh-bvh) costruito al primo uso sui mesh dei tile in cache.
  In volo la camera è una sfera di 1.5 m con sotto-passi per non attraversare i muri; a piedi due sfere
  da 0.35 m più un raggio verso il basso, così si salgono gradini fino a 50 cm e si può stare sui tetti.
  Vale solo per gli edifici già scaricati.

- Livelli di dettaglio del terreno (`src/terrain.ts`): ogni km² ha quattro griglie (passo 4, 8, 20 e 40 m).
  Per ognuna si calcola lo scarto di quota rispetto alla griglia piena (99.9° percentile, perché il
  massimo è dominato da poche pareti di roccia); a ogni frame si sceglie la griglia più grossolana il cui
  scarto proiettato resta sotto 2 pixel. Bordi verticali (skirt) coprono le fessure tra km² a livelli
  diversi. Il terreno visibile passa da 7 a 1.3–2.5 milioni di triangoli secondo la vista. Le normali
  vengono sempre dalla griglia piena, così il rilievo resta nella luce anche sui livelli grossolani.
  La collisione usa la griglia piena.
- Livelli di dettaglio degli edifici (`src/buildingLod.ts`): il tileset swisstopo contiene solo foglie a
  dettaglio pieno, quindi le versioni ridotte si generano nel browser con meshoptimizer. Per ogni tile tetti e
  muri sono uniti in un solo mesh (metà delle draw call); oltre 700 m si usa una versione con errore massimo
  di 1 m, oltre 2 km di 4 m (circa un pixel a quelle distanze), oltre 7 km il tile è nascosto. Le versioni
  ridotte si costruiscono solo quando servono, con un budget di 5 ms per frame. Dal Monte Brè gli edifici
  passano da 2.5 a 0.37 milioni di triangoli. La collisione usa sempre il mesh completo.
- Il lago è un piano `Water` di three.js a 270.75 m: in swissALTI3D il Ceresio è piatto a 270.5 m e le
  rive partono da circa 271.2 m, quindi il terreno nasconde l'acqua da solo senza maschera. La griglia
  segue la curvatura terrestre e le increspature si attenuano con la distanza per evitare ripetizioni.
  Nel riflesso entrano solo gli edifici entro 600 m dalla camera: sono la parte più costosa da ridisegnare.

Dati © swisstopo.

## Percorso disegnato

`P` porta la camera sopra l'intera area. Ogni clic aggiunge un punto sul terreno (Backspace toglie
l'ultimo, Canc svuota, WASD sposta la vista, rotella zoom), `T` sceglie tra **a piedi** (1.7 m dal suolo,
5 km/h) e **drone** (80 m, 60 km/h), `Invio` parte. Durante la corsa: Spazio pausa, rotella velocità,
trascinare per guardarsi intorno (lo sguardo poi rientra), WASD o Esc per tornare al controllo libero.
I punti diventano una curva Catmull-Rom percorsa a velocità costante; la quota segue terreno e tetti.
L'ultimo percorso resta salvato nel browser.
