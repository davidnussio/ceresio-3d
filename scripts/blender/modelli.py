"""
Modelli di Lugano 3D fatti in Blender: un albero e sedici elementi di facciata (finestre, porta-finestra, persiane,
balconi, portone, vetrina, tenda, fioriera, cornicione, marcapiano, pluviale, comignolo: FACADE_PARTS). Sono
piccoli e ripetuti migliaia di volte: pochi triangoli, niente texture, il colore sta nei vertici.

Uso, da riga di comando (costruisce ed esporta in src/models):
    blender -b -P scripts/blender/modelli.py

In un Blender aperto (console Python, o il server MCP):
    CERESIO_ROOT = '/percorso/di/ceresio-3d'
    exec(open(CERESIO_ROOT + '/scripts/blender/modelli.py').read())
    build()      # scena «Ceresio» con i modelli in fila e due edifici di prova
    export()     # src/models/albero.glb e facciata.glb; export('facciata.glb') ne scrive uno solo

Convenzioni, uguali a quelle di src/facade.ts e src/trees.ts:
  - metri; Z in alto; il muro è il piano Y = 0 e l'esterno è verso -Y (in glTF diventa +Z);
  - l'origine degli elementi di una cella è il centro dell'apertura della finestra disegnata dallo shader degli
    edifici (FACADE in src/walls.ts): cella di 2.8 x 3.05 m, apertura dal 29 al 71 % in larghezza e dal 30
    all'80 % in altezza; la porta-finestra dei balconi parte dal 3 %. Cornicione, marcapiano, pluviale e
    comignolo hanno la loro, scritta nella funzione che li fa;
  - colori dei vertici in lineare (attributo «Col»), già moltiplicati per l'occlusione ambientale. L'alfa a 1
    dice che il colore si moltiplica per quello dell'istanza (persiane, tende, insegne), a 0 che resta com'è;
  - albero: fogliame con UV al centro della texture (pieno) per le masse e 0..1 per i ciuffi,
    attributo «_bark» a 1 su tronco e rami. Le normali le ricalcola src/trees.ts.
"""

import math
import os
import random

import bpy
from mathutils import Vector, noise
from mathutils.bvhtree import BVHTree

try:
    ROOT = CERESIO_ROOT  # noqa: F821  (definita da chi esegue il file con exec)
except NameError:
    ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

CELL_W = 2.8
CELL_H = 3.05
HW = (0.71 - 0.29) * CELL_W / 2  # mezza larghezza dell'apertura
HH = (0.80 - 0.30) * CELL_H / 2  # mezza altezza dell'apertura
FLOOR = -(0.55 * CELL_H)  # quota del pavimento del piano rispetto al centro dell'apertura
DOOR_Z0 = FLOOR + 0.03 * CELL_H  # soglia della porta-finestra


AO_REACH = 0.45  # m: quanto lontano si cerca un ostacolo per l'occlusione ambientale
AO_FLOOR = 0.35  # quanta luce resta nell'angolo più chiuso


def srgb(r, g, b):
    """Colore lineare. L'alfa a 0 dice che resta com'è; a 1 si moltiplica per il colore dell'istanza."""
    return (r**2.2, g**2.2, b**2.2, 0.0)


STONE = srgb(0.76, 0.74, 0.70)
FRAME = srgb(0.93, 0.93, 0.91)
CONCRETE = srgb(0.72, 0.71, 0.68)
IRON = srgb(0.20, 0.21, 0.22)
# l'albero ha l'alfa a 1: src/trees.ts non usa la maschera del colore
LEAF = srgb(0.30, 0.42, 0.20)[:3] + (1.0,)
BARK = srgb(0.30, 0.24, 0.19)[:3] + (1.0,)


class Builder:
    """Raccoglie facce con i propri vertici: ogni faccia ha il suo colore e resta piatta."""

    def __init__(self):
        self.verts = []
        self.faces = []
        self.colors = []
        self.uvs = []
        self.bark = []

    def face(self, points, color, uvs=None, bark=0.0):
        start = len(self.verts)
        for i, p in enumerate(points):
            self.verts.append(tuple(p))
            self.colors.append(color[i] if isinstance(color, list) else color)
            self.uvs.append(uvs[i] if uvs else (0.5, 0.5))
            self.bark.append(bark)
        self.faces.append(tuple(range(start, start + len(points))))

    def box(self, x0, x1, y0, y1, z0, z1, color, skip=''):
        """Scatola con le normali verso fuori; `skip` elenca le facce da non fare (-x +x -y +y -z +z)."""
        sides = {
            '-x': [(x0, y0, z0), (x0, y0, z1), (x0, y1, z1), (x0, y1, z0)],
            '+x': [(x1, y0, z0), (x1, y1, z0), (x1, y1, z1), (x1, y0, z1)],
            '-y': [(x0, y0, z0), (x1, y0, z0), (x1, y0, z1), (x0, y0, z1)],
            '+y': [(x0, y1, z0), (x0, y1, z1), (x1, y1, z1), (x1, y1, z0)],
            '-z': [(x0, y0, z0), (x0, y1, z0), (x1, y1, z0), (x1, y0, z0)],
            '+z': [(x0, y0, z1), (x1, y0, z1), (x1, y1, z1), (x0, y1, z1)],
        }
        for name, points in sides.items():
            if name not in skip:
                self.face(points, color)

    def wall_box(self, x0, x1, z0, z1, depth, color, skip=''):
        """Scatola appoggiata al muro (Y = 0), che sporge di `depth`: la faccia contro il muro non serve."""
        self.box(x0, x1, -depth, 0.0, z0, z1, color, skip + '+y')

    def panel(self, x0, x1, z0, z1, depth, color):
        """Rettangolo parallelo al muro, a `depth` da esso."""
        self.face([(x0, -depth, z0), (x1, -depth, z0), (x1, -depth, z1), (x0, -depth, z1)], color)

    def bake_occlusion(self, wall):
        """
        Occlusione ambientale nei vertici: quanto cielo vede ogni angolo di faccia, con il muro dietro.
        Gli incavi e le giunzioni con il muro si scuriscono, e l'elemento non sembra incollato.
        """
        verts, faces = list(self.verts), list(self.faces)
        if wall:
            n = len(verts)
            verts += [(-4, 0.001, -4), (4, 0.001, -4), (4, 0.001, 4), (-4, 0.001, 4)]
            faces.append((n, n + 1, n + 2, n + 3))
        tree = BVHTree.FromPolygons(verts, faces)
        rays = []
        for i in range(96):  # direzioni sulla sfera, a spirale
            z = 1 - (2 * i + 1) / 96
            a = i * 2.399963
            rays.append(Vector((math.cos(a) * math.sqrt(1 - z * z), math.sin(a) * math.sqrt(1 - z * z), z)))
        for f in self.faces:
            points = [Vector(self.verts[i]) for i in f]
            center = sum(points, Vector()) / len(points)
            normal = Vector()
            for p, q in zip(points, points[1:] + points[:1]):
                normal += (p - center).cross(q - center)
            normal.normalize()
            for i, p in zip(f, points):
                origin = p.lerp(center, 0.06) + normal * 0.004
                open_, total = 0.0, 0.0
                for d in rays:
                    weight = d.dot(normal)
                    if weight <= 0.05:
                        continue
                    total += weight
                    if tree.ray_cast(origin, d, AO_REACH)[0] is None:
                        open_ += weight
                k = AO_FLOOR + (1 - AO_FLOOR) * open_ / total
                c = self.colors[i]
                self.colors[i] = (c[0] * k, c[1] * k, c[2] * k, c[3])

    def object(self, name, collection, bake=False, wall=True):
        if bake:
            self.bake_occlusion(wall)
        mesh = bpy.data.meshes.new(name)
        mesh.from_pydata(self.verts, [], self.faces)
        color = mesh.color_attributes.new('Col', 'FLOAT_COLOR', 'POINT')
        for i, c in enumerate(self.colors):
            color.data[i].color = c
        uv = mesh.uv_layers.new(name='UVMap')
        for loop in mesh.loops:
            uv.data[loop.index].uv = self.uvs[loop.vertex_index]
        if any(self.bark):
            bark = mesh.attributes.new('_bark', 'FLOAT', 'POINT')
            for i, b in enumerate(self.bark):
                bark.data[i].value = b
        mesh.materials.append(vertex_color_material())
        mesh.update()
        obj = bpy.data.objects.new(name, mesh)
        collection.objects.link(obj)
        return obj


def vertex_color_material():
    """Materiale che mostra il colore dei vertici: serve a vedere i modelli in Blender, non all'export."""
    mat = bpy.data.materials.get('ColoreVertici')
    if mat:
        return mat
    mat = bpy.data.materials.new('ColoreVertici')
    mat.use_nodes = True
    nodes = mat.node_tree.nodes
    bsdf = next(n for n in nodes if n.type == 'BSDF_PRINCIPLED')
    links = mat.node_tree.links
    attribute = nodes.new('ShaderNodeVertexColor')
    attribute.layer_name = 'Col'
    # come nell'app: dove l'alfa è a 1 il colore si moltiplica per quello dell'oggetto (là, dell'istanza)
    info = nodes.new('ShaderNodeObjectInfo')
    tinted = nodes.new('ShaderNodeMix')
    tinted.data_type = 'RGBA'
    tinted.blend_type = 'MULTIPLY'
    sockets = {i.identifier: i for i in tinted.inputs}
    links.new(attribute.outputs['Alpha'], sockets['Factor_Float'])
    links.new(attribute.outputs['Color'], sockets['A_Color'])
    links.new(info.outputs['Color'], sockets['B_Color'])
    links.new(next(o for o in tinted.outputs if o.identifier == 'Result_Color'), bsdf.inputs['Base Color'])
    bsdf.inputs['Roughness'].default_value = 0.85
    mat.use_backface_culling = True  # come nell'app: una faccia girata al contrario si vede già qui
    return mat


# ---------------------------------------------------------------- facciata

PLASTER = srgb(0.82, 0.78, 0.71)
STONE_DARK = srgb(0.60, 0.585, 0.56)
WOOD = srgb(0.40, 0.26, 0.17)
WOOD_DARK = srgb(0.27, 0.17, 0.11)
METAL = srgb(0.24, 0.24, 0.25)
BRASS = srgb(0.72, 0.58, 0.30)
COPPER = srgb(0.45, 0.33, 0.27)
TILE = srgb(0.63, 0.37, 0.27)
SOIL = srgb(0.55, 0.33, 0.24)
GREEN = srgb(0.27, 0.42, 0.18)
DARK = srgb(0.08, 0.09, 0.10)


def tint(shade):
    """Colore che l'istanza moltiplica per il suo (persiane, tende, insegne): lo dice l'alfa a 1."""
    return (shade, shade, shade, 1.0)


def shaded(color, k):
    return (color[0] * k, color[1] * k, color[2] * k, color[3])


def run_x(b, profile, x0, x1, color, caps=True):
    """Modanatura orizzontale: `profile` è la sezione (sporgenza, quota), dal basso verso l'alto."""
    for (dp, zp), (dq, zq) in zip(profile, profile[1:]):
        b.face([(x0, -dp, zp), (x1, -dp, zp), (x1, -dq, zq), (x0, -dq, zq)], color)
    if caps:
        # la testata arriva sempre al muro, anche quando il profilo comincia o finisce staccato
        head = [(0, profile[0][1])] * (profile[0][0] > 0) + profile + [(0, profile[-1][1])] * (profile[-1][0] > 0)
        b.face([(x1, -d, z) for d, z in reversed(head)], color)
        b.face([(x0, -d, z) for d, z in head], color)


def run_z(b, profile, z0, z1, color):
    """Modanatura verticale: `profile` è la sezione (x, sporgenza), con x crescente."""
    for (xp, dp), (xq, dq) in zip(profile, profile[1:]):
        b.face([(xp, -dp, z0), (xq, -dq, z0), (xq, -dq, z1), (xp, -dp, z1)], color)


def jambs(b, profile, z0, z1, color):
    """Due stipiti a specchio: `profile` parte dal filo dell'apertura (x = 0) e va verso l'esterno."""
    run_z(b, [(HW + x, d) for x, d in profile], z0, z1, color)
    run_z(b, [(-HW - x, d) for x, d in reversed(profile)], z0, z1, color)


def sill(b, z0, half, depth, height, color):
    """Davanzale con il naso smussato e il gocciolatoio."""
    run_x(b, [(0, z0 - height), (depth - 0.03, z0 - height), (depth, z0 - height * 0.62), (depth, z0 - 0.012), (depth - 0.012, z0), (0, z0 + 0.012)], -half, half, color)


def make_window(collection):
    """Finestra semplice: cornice liscia con lo spigolo smussato e davanzale in pietra."""
    b = Builder()
    jambs(b, [(0, 0), (0, 0.045), (0.105, 0.045), (0.12, 0.03), (0.12, 0)], -HH, HH, STONE)
    run_x(b, [(0, HH), (0.05, HH), (0.05, HH + 0.125), (0.035, HH + 0.14), (0, HH + 0.14)], -HW - 0.12, HW + 0.12, STONE)
    sill(b, -HH, HW + 0.18, 0.15, 0.08, STONE)
    return b.object('finestra', collection, bake=True)


HOOD = [(0, 0.27), (0.075, 0.27), (0.085, 0.30), (0.13, 0.335), (0.19, 0.35), (0.19, 0.385), (0.165, 0.40), (0, 0.43)]


def rich_surround(b, z0):
    """Cornice da palazzo: stipiti a due fasce, fregio e cimasa sporgente su due mensoline."""
    jambs(b, [(0, 0), (0, 0.04), (0.06, 0.04), (0.075, 0.06), (0.125, 0.06), (0.14, 0.045), (0.14, 0)], z0, HH, STONE)
    run_x(b, [(0, HH), (0.04, HH), (0.04, HH + 0.06), (0.06, HH + 0.075), (0.06, HH + 0.14), (0.035, HH + 0.15), (0.035, HH + 0.27), (0, HH + 0.27)], -HW - 0.14, HW + 0.14, STONE)
    run_x(b, [(d, HH + z) for d, z in HOOD], -HW - 0.24, HW + 0.24, STONE)
    for side in (-1, 1):
        x0, x1 = sorted((side * (HW + 0.05), side * (HW + 0.15)))
        run_x(b, [(0, HH + 0.10), (0.05, HH + 0.10), (0.075, HH + 0.17), (0.13, HH + 0.24), (0.13, HH + 0.27)], x0, x1, STONE)


def make_rich_window(collection):
    b = Builder()
    rich_surround(b, -HH)
    sill(b, -HH, HW + 0.21, 0.17, 0.085, STONE)
    for x in (-HW - 0.03, HW + 0.03):
        run_x(b, [(0, -HH - 0.27), (0.045, -HH - 0.25), (0.07, -HH - 0.17), (0.12, -HH - 0.115), (0.12, -HH - 0.085)], x - 0.055, x + 0.055, STONE)
    return b.object('finestra-ricca', collection, bake=True)


def make_door(collection):
    """Porta-finestra dei balconi: la cornice arriva al pavimento, con una soglia bassa."""
    b = Builder()
    jambs(b, [(0, 0), (0, 0.045), (0.105, 0.045), (0.12, 0.03), (0.12, 0)], DOOR_Z0, HH, STONE)
    run_x(b, [(0, HH), (0.05, HH), (0.05, HH + 0.125), (0.035, HH + 0.14), (0, HH + 0.14)], -HW - 0.12, HW + 0.12, STONE)
    sill(b, DOOR_Z0, HW + 0.12, 0.09, 0.04, STONE)
    return b.object('porta', collection, bake=True)


def leaf(b, at, width, z0, z1, flip, slats=(7, 9)):
    """
    Battente a stecche inclinate. `at(u, z, d)` dà il punto a distanza `d` davanti al piano del battente.
    Ogni stecca sporge in basso e rientra in alto, dove la copre l'ombra di quella sopra.
    """
    stile = 0.055
    rail = 0.08

    def quad(points, shades):
        if flip:
            points = points[::-1]  # la faccia guarda sempre fuori dal muro
            shades = shades[::-1]
        b.face(points, [tint(s) for s in shades])

    def flat(u0, u1, za, zb, d, shade):
        quad([at(u0, za, d), at(u1, za, d), at(u1, zb, d), at(u0, zb, d)], [shade] * 4)

    flat(stile, width - stile, z0 + rail, z1 - rail, -0.016, 0.16)  # il buio dietro le stecche
    zm = z0 + (z1 - z0) * slats[0] / (slats[0] + slats[1])  # traversa
    flat(0, stile, z0, z1, 0.012, 0.95)
    flat(width - stile, width, z0, z1, 0.012, 0.95)
    for za, zb in ((z0, z0 + rail), (zm - rail / 2, zm + rail / 2), (z1 - rail, z1)):
        flat(stile, width - stile, za, zb, 0.012, 0.95)
    for za, zb, n in ((z0 + rail, zm - rail / 2, slats[0]), (zm + rail / 2, z1 - rail, slats[1])):
        step = (zb - za) / n
        for i in range(n):
            z = za + i * step
            quad(
                [at(stile, z, 0.012), at(width - stile, z, 0.012), at(width - stile, z + step, -0.014), at(stile, z + step, -0.014)],
                [1.0, 1.0, 0.30, 0.30],
            )


BALCONY_TOP = FLOOR + 0.05
SHUTTER_W = 0.565
SHUTTER_X = HW + 0.135  # cardine: subito fuori dalla cornice


def open_shutters(name, collection, z0, slats):
    """Persiane aperte, ripiegate sul muro ai lati dell'apertura."""
    b = Builder()
    z1 = HH - 0.005
    for side in (-1, 1):

        def at(u, z, d=0.0):
            # il battente si scosta un po' dal muro verso il bordo libero
            return (side * (SHUTTER_X + u), -(0.055 + 0.035 * (u / SHUTTER_W) + d), z)

        leaf(b, at, SHUTTER_W, z0, z1, side < 0, slats)
        f, k = 0.012, -0.018
        edges = [
            [at(SHUTTER_W, z0, f), at(SHUTTER_W, z0, k), at(SHUTTER_W, z1, k), at(SHUTTER_W, z1, f)],
            [at(0, z0, k), at(0, z0, f), at(0, z1, f), at(0, z1, k)],
            [at(0, z1, f), at(SHUTTER_W, z1, f), at(SHUTTER_W, z1, k), at(0, z1, k)],
            [at(0, z0, k), at(SHUTTER_W, z0, k), at(SHUTTER_W, z0, f), at(0, z0, f)],
        ]
        for points in edges:
            b.face(points[::-1] if side < 0 else points, tint(0.8))
        # fermapersiana
        x = side * (SHUTTER_X + SHUTTER_W * 0.72)
        b.box(x - 0.012, x + 0.012, -0.115, 0, z0 - 0.045, z0 + 0.015, IRON, skip='+y-z')
    return b.object(name, collection, bake=True)


def make_shutters(collection):
    return open_shutters('persiane', collection, -HH + 0.01, (7, 9))


def make_door_shutters(collection):
    """Le stesse per la porta-finestra di un balcone, alte fino al pavimento."""
    return open_shutters('persiane-porta', collection, BALCONY_TOP + 0.06, (11, 14))


def make_closed_shutters(collection):
    """Persiane chiuse: due battenti dentro la cornice."""
    b = Builder()
    z0, z1 = -HH + 0.012, HH - 0.005
    for side in (-1, 1):

        def at(u, z, d=0.0):
            return (side * (0.004 + u), -(0.020 + d), z)

        leaf(b, at, HW - 0.008, z0, z1, side < 0)
    # battuta al centro
    b.wall_box(-0.018, 0.018, z0, z1, 0.042, tint(0.9), skip='-z')
    return b.object('persiane-chiuse', collection, bake=True)


def rods(b, x0, y0, x1, y1, count, za, zb, r, color):
    """Bacchette verticali a tre facce lungo un segmento in pianta."""
    for i in range(count):
        t = (i + 0.5) / count
        x, y = x0 + (x1 - x0) * t, y0 + (y1 - y0) * t
        ring = [(x + r * math.cos(a), y + r * math.sin(a)) for a in (-math.pi / 2, math.pi / 6, math.pi * 5 / 6)]
        for (xa, ya), (xb, yb) in zip(ring, ring[1:] + ring[:1]):
            b.face([(xa, ya, za), (xb, yb, za), (xb, yb, zb), (xa, ya, zb)], color)


def rails(b, half, depth, levels, color):
    """Correnti orizzontali su tre lati: (quota inferiore, quota superiore, spessore)."""
    for za, zb, w in levels:
        b.box(-half, half, -depth, -depth + w, za, zb, color)
        for side in (-1, 1):
            xa, xb = sorted((side * half, side * (half - w)))
            b.box(xa, xb, -depth + w, 0.0, za, zb, color, skip='-y+y')


def make_balcony(collection):
    """Balcone in pietra su due mensole a voluta, con la ringhiera di ferro."""
    b = Builder()
    half, depth, top = 1.36, 0.98, BALCONY_TOP
    slab = [(0, top - 0.17), (depth - 0.10, top - 0.17), (depth - 0.09, top - 0.12), (depth - 0.03, top - 0.075), (depth, top - 0.06), (depth, top - 0.015), (depth - 0.015, top), (0, top)]
    run_x(b, slab, -half, half, STONE)
    for x in (-0.95, 0.95):
        z = top - 0.17
        scroll = [(0, z - 0.52), (0.07, z - 0.50), (0.13, z - 0.42), (0.13, z - 0.32), (0.24, z - 0.22), (0.46, z - 0.17), (0.62, z - 0.13), (0.68, z - 0.07), (0.68, z)]
        run_x(b, scroll, x - 0.075, x + 0.075, STONE)

    e, front, rail = half - 0.05, depth - 0.05, 1.0
    rails(b, e, front, [(top + 0.08, top + 0.10, 0.03), (top + 0.80, top + 0.815, 0.025), (top + rail - 0.03, top + rail, 0.05)], IRON)
    for side in (-1, 1):
        xa, xb = sorted((side * e, side * (e - 0.035)))
        b.box(xa, xb, -front, -front + 0.035, top, top + rail - 0.03, IRON, skip='-z+z')
    rods(b, -e + 0.03, -front + 0.014, e - 0.03, -front + 0.014, 21, top + 0.10, top + rail - 0.03, 0.011, IRON)
    for side in (-1, 1):
        rods(b, side * (e - 0.014), -front + 0.05, side * (e - 0.014), -0.02, 7, top + 0.10, top + rail - 0.03, 0.011, IRON)
    return b.object('balcone', collection, bake=True)


def make_modern_balcony(collection):
    """Balcone dei condomini: soletta sottile, parapetto pieno colorato e corrimano d'acciaio."""
    b = Builder()
    half, depth, top = 1.28, 1.15, BALCONY_TOP
    b.wall_box(-half, half, top - 0.18, top, depth, CONCRETE)
    za, zb, w = top + 0.09, top + 0.86, 0.05
    d = depth - 0.03
    b.box(-half + 0.02, half - 0.02, -d, -d + w, za, zb, tint(1.0))
    for side in (-1, 1):
        xa, xb = sorted((side * (half - 0.02), side * (half - 0.02 - w)))
        b.box(xa, xb, -d + w, 0, za, zb, tint(1.0), skip='-y+y')
    rails(b, half - 0.025, d - 0.005, [(top + 0.96, top + 1.0, 0.04)], METAL)
    for x in (-half + 0.05, -0.42, 0.42, half - 0.05):
        b.box(x - 0.015, x + 0.015, -d + 0.01, -d + 0.04, top, top + 0.97, METAL, skip='-z+z')
    return b.object('balcone-moderno', collection, bake=True)


ENTRY_HW = 0.72
ENTRY_TOP = FLOOR + 2.62


def raised_panel(b, x0, x1, z0, z1, d, color):
    """Specchiatura di una porta: cornice incassata e pannello bugnato."""
    m, i = 0.028, 0.07
    outer = [(x0, z0), (x1, z0), (x1, z1), (x0, z1)]
    groove = [(x0 + m, z0 + m), (x1 - m, z0 + m), (x1 - m, z1 - m), (x0 + m, z1 - m)]
    inner = [(x0 + i, z0 + i), (x1 - i, z0 + i), (x1 - i, z1 - i), (x0 + i, z1 - i)]

    def ring(a, da, c, dc, k):
        for n in range(4):
            p, q = a[n], a[(n + 1) % 4]
            r, s = c[(n + 1) % 4], c[n]
            b.face([(p[0], -da, p[1]), (q[0], -da, q[1]), (r[0], -dc, r[1]), (s[0], -dc, s[1])], shaded(color, k[n]))

    ring(outer, d, groove, d - 0.022, (1.1, 0.8, 0.45, 0.8))
    ring(groove, d - 0.022, inner, d, (0.65, 0.9, 1.15, 0.9))
    b.panel(inner[0][0], inner[1][0], inner[0][1], inner[2][1], d, color)


def make_entry(collection):
    """Portone: portale in pietra con chiave e cimasa, due battenti a pannelli, sopraluce, gradino."""
    b = Builder()
    w, z0, z1 = ENTRY_HW, FLOOR + 0.14, ENTRY_TOP
    step = z0
    leaf_top = FLOOR + 2.16
    # stipiti su un basamento più largo
    section = [(0, 0), (0, 0.10), (0.05, 0.10), (0.065, 0.13), (0.21, 0.13), (0.225, 0.11), (0.225, 0)]
    run_z(b, [(w + x, d) for x, d in section], step, z1, STONE)
    run_z(b, [(-w - x, d) for x, d in reversed(section)], step, z1, STONE)
    for side in (-1, 1):
        x0, x1 = sorted((side * (w - 0.005), side * (w + 0.25)))
        b.wall_box(x0, x1, FLOOR, step + 0.30, 0.16, STONE_DARK, skip='-z')
    run_x(b, [(0, z1), (0.10, z1), (0.10, z1 + 0.05), (0.13, z1 + 0.065), (0.13, z1 + 0.20), (0, z1 + 0.20)], -w - 0.225, w + 0.225, STONE)
    run_x(b, [(d * 1.25, z1 + z - 0.07) for d, z in HOOD], -w - 0.31, w + 0.31, STONE)
    run_x(b, [(0, z1 - 0.02), (0.15, z1 - 0.02), (0.18, z1 + 0.20), (0, z1 + 0.20)], -0.09, 0.09, STONE)
    # gradino
    run_x(b, [(0, FLOOR - 0.25), (0.36, FLOOR - 0.25), (0.36, step - 0.02), (0.345, step), (0, step)], -w - 0.12, w + 0.12, STONE_DARK)
    # battenti
    d = 0.045
    for side in (-1, 1):
        x0, x1 = sorted((side * 0.012, side * (w - 0.0)))
        b.panel(x0, x1, step, step + 0.10, d, WOOD_DARK)
        zs = [step + 0.10, step + 0.62, step + 1.42, leaf_top - 0.05]
        b.panel(x0, x0 + 0.075, zs[0], leaf_top, d, WOOD)
        b.panel(x1 - 0.075, x1, zs[0], leaf_top, d, WOOD)
        for n, (za, zb) in enumerate(zip(zs, zs[1:])):
            b.panel(x0 + 0.075, x1 - 0.075, zb - 0.0, zb + 0.05, d, WOOD) if n < 2 else b.panel(x0 + 0.075, x1 - 0.075, zb, leaf_top, d, WOOD)
            raised_panel(b, x0 + 0.075, x1 - 0.075, za + (0.05 if n else 0.0), zb, d, WOOD)
        # maniglia
        hx = side * 0.075
        b.box(hx - 0.016, hx + 0.016, -d - 0.045, -d, step + 0.92, step + 1.10, BRASS, skip='+y')
    b.panel(-0.012, 0.012, step, leaf_top, d - 0.01, DARK)
    # sopraluce con tre montanti
    b.panel(-w, w, leaf_top + 0.07, z1, 0.03, DARK)
    b.wall_box(-w, w, leaf_top, leaf_top + 0.07, 0.065, WOOD, skip='-x+x')
    for x in (-w / 2, 0, w / 2):
        b.wall_box(x - 0.014, x + 0.014, leaf_top + 0.07, z1, 0.05, IRON, skip='-z+z')
    # citofono
    b.wall_box(w + 0.30, w + 0.42, step + 1.15, step + 1.42, 0.02, METAL)
    return b.object('portone', collection, bake=True)


SHOP_HW = 0.44 * CELL_W
SHOP_Z0 = (0.10 - 0.55) * CELL_H
SHOP_Z1 = (0.84 - 0.55) * CELL_H
SHOP_SIGN = SHOP_Z1 + 0.36


def make_shopfront(collection):
    """Vetrina: due pilastri, zoccolo, telaio di metallo attorno al vetro e fascia dell'insegna colorata."""
    b = Builder()
    edge = CELL_W / 2 - 0.005
    pillar = edge - SHOP_HW
    for side in (-1, 1):
        section = [(0, 0), (0, 0.07), (0.02, 0.09), (pillar, 0.09), (pillar, 0)]
        points = [(SHOP_HW + x, d) for x, d in section] if side > 0 else [(-SHOP_HW - x, d) for x, d in reversed(section)]
        run_z(b, points, FLOOR, SHOP_Z1, STONE)
    b.wall_box(-SHOP_HW, SHOP_HW, FLOOR, SHOP_Z0, 0.07, STONE_DARK, skip='-x+x-z')
    t = 0.05
    for x0, x1, z0, z1 in ((-SHOP_HW, -SHOP_HW + t, SHOP_Z0, SHOP_Z1), (SHOP_HW - t, SHOP_HW, SHOP_Z0, SHOP_Z1), (-SHOP_HW + t, SHOP_HW - t, SHOP_Z0, SHOP_Z0 + t), (-SHOP_HW + t, SHOP_HW - t, SHOP_Z1 - t, SHOP_Z1)):
        b.wall_box(x0, x1, z0, z1, 0.035, METAL)
    run_x(b, [(0, SHOP_Z1), (0.10, SHOP_Z1), (0.12, SHOP_Z1 + 0.04), (0.10, SHOP_Z1 + 0.05)], -edge, edge, METAL)
    run_x(b, [(0.10, SHOP_Z1 + 0.05), (0.10, SHOP_SIGN - 0.05)], -edge, edge, tint(1.0), caps=False)
    run_x(b, [(0.10, SHOP_SIGN - 0.05), (0.15, SHOP_SIGN - 0.03), (0.15, SHOP_SIGN), (0, SHOP_SIGN + 0.02)], -edge, edge, STONE)
    return b.object('vetrina', collection, bake=True)


def make_awning(collection):
    """Tenda da sole a strisce sopra una vetrina, con la mantovana e i due bracci."""
    b = Builder()
    half, reach = CELL_W / 2 - 0.05, 1.05
    top, low = SHOP_Z1 + 0.04, SHOP_Z1 - 0.40
    stripes = 9
    for i in range(stripes):
        x0 = -half + 2 * half * i / stripes
        x1 = -half + 2 * half * (i + 1) / stripes
        color = tint(1.0) if i % 2 == 0 else srgb(0.93, 0.91, 0.86)[:3] + (0.0,)
        slope = [(x0, -reach, low), (x1, -reach, low), (x1, -0.11, top), (x0, -0.11, top)]
        b.face(slope, color)
        b.face(slope[::-1], shaded(color, 0.55))
        drop = [(x0, -reach, low - 0.13), ((x0 + x1) / 2, -reach, low - 0.18), (x1, -reach, low - 0.13), (x1, -reach, low), (x0, -reach, low)]
        b.face(drop, color)
        b.face(drop[::-1], shaded(color, 0.6))
    for x in (-half + 0.06, half - 0.06):
        b.face([(x, -0.10, low - 0.05), (x, -reach + 0.02, low - 0.02), (x, -reach + 0.02, low + 0.01), (x, -0.10, low - 0.01)], METAL)
        b.face([(x, -0.10, low - 0.01), (x, -reach + 0.02, low + 0.01), (x, -reach + 0.02, low - 0.02), (x, -0.10, low - 0.05)], METAL)
    return b.object('tenda', collection, bake=True)


def make_planter(collection):
    """Cassetta di gerani sul davanzale: i fiori prendono il colore dell'istanza."""
    rnd = random.Random(7)
    b = Builder()
    z0, h, w = -HH + 0.006, 0.14, 0.46
    b.box(-w, w, -0.150, -0.012, z0, z0 + h, SOIL, skip='-z')
    for i in range(46):
        x = rnd.uniform(-w, w)
        y = -rnd.uniform(0.02, 0.20)
        z = z0 + h + rnd.uniform(-0.07, 0.17) - max(0, -y - 0.12) * 0.9
        flower = i % 5 < 2
        r = rnd.uniform(0.030, 0.045) if flower else rnd.uniform(0.04, 0.062)
        n = Vector((rnd.uniform(-0.7, 0.7), -1.0, rnd.uniform(-0.1, 1.0))).normalized()
        t = n.cross(Vector((rnd.uniform(-1, 1), 0.2, rnd.uniform(-1, 1)))).normalized()
        s = n.cross(t)
        p = Vector((x, y - (0.03 if flower else 0), z + (0.04 if flower else 0)))
        points = [p - t * r - s * r * 0.6, p + t * r - s * r * 0.6, p + t * r * 0.5 + s * r, p - t * r * 0.5 + s * r]
        if (points[1] - points[0]).cross(points[2] - points[0]).dot(n) < 0:
            points.reverse()
        b.face(points, tint(rnd.uniform(0.75, 1.0)) if flower else shaded(GREEN, rnd.uniform(0.7, 1.25)))
    return b.object('fioriera', collection, bake=True)


CORNICE_W = 1.4


def make_cornice(collection):
    """Un tratto di cornicione, da ripetere sotto la gronda: modanature e due modiglioni. La quota 0 è la cima del muro."""
    b = Builder()
    half = CORNICE_W / 2
    run_x(b, [(0, -0.46), (0.035, -0.46), (0.05, -0.44), (0.05, -0.38), (0.09, -0.34), (0.09, -0.21), (0.30, -0.21), (0.30, -0.13), (0.33, -0.12), (0.39, -0.05), (0.39, 0.0), (0, 0.02)], -half, half, STONE)
    for x in (-half / 2, half / 2):
        run_x(b, [(0.09, -0.34), (0.14, -0.32), (0.26, -0.25), (0.26, -0.21)], x - 0.07, x + 0.07, STONE)
    return b.object('cornicione', collection, bake=True)


def make_stringcourse(collection):
    """Marcapiano lungo un metro: si allunga quanto il muro. La quota 0 è quella del piano."""
    b = Builder()
    run_x(b, [(0, -0.13), (0.03, -0.12), (0.045, -0.05), (0.08, -0.02), (0.08, 0.05), (0.065, 0.065), (0, 0.09)], -0.5, 0.5, STONE)
    return b.object('marcapiano', collection, bake=True)


def make_downpipe(collection):
    """Pluviale alto un metro: si allunga dal suolo alla gronda."""
    b = Builder()
    r, d = 0.048, 0.085
    ring = [(r * math.cos(a), -d + r * math.sin(a)) for a in (math.tau * k / 7 for k in range(7))]
    for (xa, ya), (xb, yb) in zip(ring, ring[1:] + ring[:1]):
        b.face([(xa, ya, 0), (xb, yb, 0), (xb, yb, 1), (xa, ya, 1)], COPPER)
    return b.object('pluviale', collection, bake=True)


def make_chimney(collection):
    """Comignolo: canna intonacata, lastra, quattro pilastrini e un tettuccio di coppi. L'origine è sul tetto."""
    b = Builder()
    sx, sy, top = 0.34, 0.27, 1.05
    b.box(-sx, sx, -sy, sy, -1.3, top, PLASTER, skip='-z+z')
    b.box(-sx - 0.03, sx + 0.03, -sy - 0.03, sy + 0.03, -0.12, 0.10, COPPER, skip='-z')
    b.box(-sx - 0.07, sx + 0.07, -sy - 0.07, sy + 0.07, top, top + 0.07, STONE_DARK)
    z0, z1 = top + 0.07, top + 0.31
    for x in (-1, 1):
        for y in (-1, 1):
            xa, xb = sorted((x * sx, x * (sx - 0.13)))
            ya, yb = sorted((y * sy, y * (sy - 0.13)))
            b.box(xa, xb, ya, yb, z0, z1, PLASTER, skip='-z+z')
    b.box(-sx + 0.10, sx - 0.10, -sy + 0.10, sy - 0.10, z0, z1, DARK, skip='-z+z')
    ox, oy, ridge = sx + 0.10, sy + 0.12, z1 + 0.24
    b.face([(-ox, -oy, z1), (ox, -oy, z1), (ox, 0, ridge), (-ox, 0, ridge)], TILE)
    b.face([(ox, oy, z1), (-ox, oy, z1), (-ox, 0, ridge), (ox, 0, ridge)], TILE)
    b.face([(ox, -oy, z1), (ox, oy, z1), (ox, 0, ridge)], PLASTER)
    b.face([(-ox, oy, z1), (-ox, -oy, z1), (-ox, 0, ridge)], PLASTER)
    b.face([(-ox, oy, z1), (ox, oy, z1), (ox, -oy, z1), (-ox, -oy, z1)], STONE_DARK)
    return b.object('comignolo', collection, bake=True, wall=False)


FACADE_PARTS = {
    'finestra': make_window,
    'finestra-ricca': make_rich_window,
    'porta': make_door,
    'persiane': make_shutters,
    'persiane-porta': make_door_shutters,
    'persiane-chiuse': make_closed_shutters,
    'balcone': make_balcony,
    'balcone-moderno': make_modern_balcony,
    'portone': make_entry,
    'vetrina': make_shopfront,
    'tenda': make_awning,
    'fioriera': make_planter,
    'cornicione': make_cornice,
    'marcapiano': make_stringcourse,
    'pluviale': make_downpipe,
    'comignolo': make_chimney,
}


# ------------------------------------------------------------------ albero

TREE_H = 10.0  # m; la chioma è larga circa 6 m: il rapporto medio che src/trees.ts dà alle istanze


def icosphere(subdivisions):
    """Vertici (unitari) e facce di un'icosfera, senza creare oggetti."""
    import bmesh

    bm = bmesh.new()
    bmesh.ops.create_icosphere(bm, subdivisions=subdivisions, radius=1.0)
    verts = [v.co.normalized() for v in bm.verts]
    faces = [[v.index for v in f.verts] for f in bm.faces]
    bm.free()
    return verts, faces


def tube(b, path, radii, sides, color):
    """Tubo lungo una spezzata, con raggio per punto; chiuso in cima da un ventaglio."""
    rings = []
    for i, p in enumerate(path):
        a = path[max(i - 1, 0)]
        c = path[min(i + 1, len(path) - 1)]
        axis = (c - a).normalized()
        ref = Vector((1, 0, 0)) if abs(axis.x) < 0.9 else Vector((0, 1, 0))
        u = axis.cross(ref).normalized()
        v = axis.cross(u)
        rings.append([p + (u * math.cos(k * math.tau / sides) + v * math.sin(k * math.tau / sides)) * radii[i] for k in range(sides)])
    for i in range(len(rings) - 1):
        for k in range(sides):
            n = (k + 1) % sides
            b.face([rings[i][k], rings[i][n], rings[i + 1][n], rings[i + 1][k]], color, bark=1.0)


def make_tree(collection):
    rnd = random.Random(20261212)
    b = Builder()

    # masse di fogliame: centro, raggio orizzontale, raggio verticale
    lumps = [
        (Vector((0.1, 0.0, 6.1)), 2.25, 2.9),
        (Vector((1.45, 0.55, 5.1)), 1.65, 1.9),
        (Vector((-1.3, 1.0, 5.3)), 1.6, 1.85),
        (Vector((-0.35, -1.5, 5.0)), 1.7, 1.9),
        (Vector((0.95, -0.95, 7.2)), 1.35, 1.6),
        (Vector((-0.2, 0.2, 8.15)), 1.55, 1.8),
    ]

    # tronco, un po' storto e più largo al piede
    trunk = [Vector((0, 0, -0.2)), Vector((0.02, 0.0, 0.6)), Vector((0.1, 0.05, 2.0)), Vector((0.05, -0.06, 3.4)), Vector((0.1, 0.0, 4.9))]
    tube(b, trunk, [0.36, 0.25, 0.21, 0.18, 0.10], 7, BARK)
    # un ramo per massa laterale, dal tronco verso il suo centro
    for (center, _r, _rz), start in zip(lumps[1:5], (2.6, 2.9, 2.4, 3.3)):
        base = Vector((0.07, 0.0, start))
        tip = center + Vector((0, 0, -0.5))
        mid = base.lerp(tip, 0.5) + Vector((rnd.uniform(-0.2, 0.2), rnd.uniform(-0.2, 0.2), -0.35))
        tube(b, [base, mid, tip], [0.11, 0.08, 0.035], 5, BARK)

    # masse a bozzi: danno il volume e restano opache (UV al centro della texture)
    verts, faces = icosphere(2)
    for li, (center, r, rz) in enumerate(lumps):
        points = []
        for d in verts:
            bump = noise.noise(d * 1.9 + Vector((li * 7.3, 1.7, 4.1))) + 0.5 * noise.noise(d * 4.3 + Vector((2.2, li * 3.1, 0.3)))
            k = (1 + 0.30 * bump) * 0.86
            points.append(center + Vector((d.x * r * k, d.y * r * k, d.z * rz * k)))
        for f in faces:
            b.face([points[i] for i in f], LEAF)

    # ciuffi di foglie che escono dalle masse e rompono il profilo
    weights = [r * r for _c, r, _rz in lumps]
    for _ in range(110):
        center, r, rz = rnd.choices(lumps, weights)[0]
        # più spesso in alto e verso l'esterno dell'albero
        d = Vector((rnd.uniform(-1, 1) + center.x * 0.5, rnd.uniform(-1, 1) + center.y * 0.5, rnd.uniform(-0.6, 1.3))).normalized()
        p = center + Vector((d.x * r, d.y * r, d.z * rz)) * 0.92
        n = (d + Vector((rnd.uniform(-0.5, 0.5), rnd.uniform(-0.5, 0.5), rnd.uniform(-0.5, 0.5)))).normalized()
        t = Vector((rnd.uniform(-1, 1), rnd.uniform(-1, 1), rnd.uniform(-1, 1))).cross(n).normalized()
        s = n.cross(t)
        half = rnd.uniform(0.62, 1.05)
        corners = [p - t * half - s * half, p + t * half - s * half, p + t * half + s * half, p - t * half + s * half]
        b.face(corners, LEAF, uvs=[(0, 0), (1, 0), (1, 1), (0, 1)])
    return b.object('albero', collection)


# --------------------------------------------------------------- scena


def collection(scene, name):
    old = bpy.data.collections.get(name)
    if old:
        for obj in list(old.objects):
            mesh = obj.data
            bpy.data.objects.remove(obj)
            if mesh and mesh.users == 0:
                bpy.data.meshes.remove(mesh)
        bpy.data.collections.remove(old)
    col = bpy.data.collections.new(name)
    scene.collection.children.link(col)
    return col


def simple_material(name, color, roughness=0.9, metallic=0.0):
    mat = bpy.data.materials.get(name) or bpy.data.materials.new(name)
    mat.use_nodes = True
    bsdf = next(n for n in mat.node_tree.nodes if n.type == 'BSDF_PRINCIPLED')
    bsdf.inputs['Base Color'].default_value = color[:3] + (1.0,)
    bsdf.inputs['Roughness'].default_value = roughness
    bsdf.inputs['Metallic'].default_value = metallic
    return mat


def make_preview(col, models):
    """
    Un palazzo di prova di cinque finestre per quattro piani e, accanto, un condominio moderno. Le aperture
    sono vere, con il vetro in fondo: nell'app la profondità la disegna lo shader (src/buildingLod.ts).
    """
    glass = simple_material('Vetro', srgb(0.10, 0.13, 0.16), 0.04)
    ground = Builder()
    ground.face([(-12, -30, 0), (40, -30, 0), (40, 0, 0), (-12, 0, 0)], srgb(0.50, 0.49, 0.47))
    ground.object('strada', col)

    def place(name, x, z, color=(1, 1, 1), scale=(1, 1, 1)):
        copy = bpy.data.objects.new(f'{name}.anteprima', models[name].data)
        copy.location = (x, 0, z)
        copy.scale = scale
        copy.color = tuple(c**2.2 for c in color) + (1.0,)
        col.objects.link(copy)

    def facade(x0, cols, rows, wall, pick, eave):
        """Muro con le aperture; `pick(cx, cy)` dà gli elementi della cella e l'apertura da fare nel muro."""
        b, panes = Builder(), Builder()
        for cy in range(rows):
            for cx in range(cols):
                xa, za = x0 + cx * CELL_W, cy * CELL_H
                x, z = xa + CELL_W / 2, za + 0.55 * CELL_H
                parts, hole = pick(cx, cy)
                for part, color in parts:
                    place(part, x, z, color)
                xb, zb = xa + CELL_W, za + CELL_H
                if not hole:
                    b.panel(xa, xb, za, zb, 0, wall)
                    continue
                w, z0, z1, deep = hole
                z0, z1 = z + z0, z + z1
                b.panel(xa, x - w, za, zb, 0, wall)
                b.panel(x + w, xb, za, zb, 0, wall)
                b.panel(x - w, x + w, za, z0, 0, wall)
                b.panel(x - w, x + w, z1, zb, 0, wall)
                b.face([(x - w, 0, z0), (x - w, deep, z0), (x - w, deep, z1), (x - w, 0, z1)], wall)
                b.face([(x + w, deep, z0), (x + w, 0, z0), (x + w, 0, z1), (x + w, deep, z1)], wall)
                b.face([(x - w, 0, z0), (x + w, 0, z0), (x + w, deep, z0), (x - w, deep, z0)], STONE)
                b.face([(x - w, deep, z1), (x + w, deep, z1), (x + w, 0, z1), (x - w, 0, z1)], wall)
                panes.panel(x - w, x + w, z0, z1, -deep, wall)
                f = 0.055
                for fa, fb, ga, gb in ((x - w, x - w + f, z0, z1), (x + w - f, x + w, z0, z1), (x - w, x + w, z0, z0 + f), (x - w, x + w, z1 - f, z1), (x - 0.04, x + 0.04, z0, z1)):
                    b.panel(fa, fb, ga, gb, -deep + 0.03, FRAME)
        x1, top = x0 + cols * CELL_W, rows * CELL_H
        b.panel(x0, x1, top, eave, 0, wall)
        for x, flip in ((x0, False), (x1, True)):
            side = [(x, 8, 0), (x, 0, 0), (x, 0, eave), (x, 8, eave)]
            b.face(side[::-1] if flip else side, wall)
        b.object('muro', col)
        panes.object('vetri', col).data.materials[0] = glass
        return x1

    window = (HW, -HH, HH, 0.16)
    door = (HW, DOOR_Z0, HH, 0.16)
    shop = (SHOP_HW, SHOP_Z0, SHOP_Z1, 0.25)
    green, red, white = (0.24, 0.35, 0.27), (0.62, 0.16, 0.13), (1, 1, 1)

    def palazzo(cx, cy):
        if cy == 0:
            if cx == 2:
                return [('portone', white)], None
            return [('vetrina', red if cx < 2 else green)] + ([('tenda', red if cx < 2 else green)] if cx != 4 else []), shop
        if cx == 2:
            return [('porta', white), ('balcone', white), ('persiane-porta', green)], door
        rich = [('finestra-ricca', white)]
        if (cx * 7 + cy * 3) % 5 == 0:
            return rich + [('persiane-chiuse', green)], window
        return rich + [('persiane', green)] + ([('fioriera', (0.85, 0.15, 0.2))] if (cx + cy) % 3 == 0 else []), window

    def modern(cx, cy):
        if cx % 2 == 1 and cy:
            return [('balcone-moderno', (0.86, 0.82, 0.74))], door
        return [], window

    eave = 4 * CELL_H + 0.9
    x1 = facade(0, 5, 4, srgb(0.84, 0.74, 0.55), palazzo, eave)
    n = round(x1 / CORNICE_W)
    for i in range(n):
        place('cornicione', (i + 0.5) * x1 / n, eave, scale=(x1 / n / CORNICE_W, 1, 1))
    place('marcapiano', x1 / 2, CELL_H, scale=(x1, 1, 1))
    for x in (0.14, x1 - 0.14):
        place('pluviale', x, 0, scale=(1, 1, eave - 0.4))
    # falda del tetto, che sporge sopra il cornicione
    roof = Builder()
    roof.face([(-0.5, -0.65, eave - 0.05), (x1 + 0.5, -0.65, eave - 0.05), (x1 + 0.5, 6, eave + 2.6), (-0.5, 6, eave + 2.6)], TILE)
    roof.face([(-0.5, 6, eave + 2.48), (x1 + 0.5, 6, eave + 2.48), (x1 + 0.5, -0.65, eave - 0.17), (-0.5, -0.65, eave - 0.17)], WOOD)
    roof.panel(-0.5, x1 + 0.5, eave - 0.17, eave - 0.05, 0.65, COPPER)
    roof.object('falda', col)
    for x in (2.6, 10.4):
        chimney = bpy.data.objects.new('comignolo.anteprima', models['comignolo'].data)
        chimney.location = (x, 3.6, eave + 1.65)
        col.objects.link(chimney)
    facade(x1 + 3, 3, 4, srgb(0.86, 0.85, 0.82), modern, 4 * CELL_H + 0.4)
    tree = bpy.data.objects.new('albero.anteprima', models['albero'].data)
    tree.location = (-6, -5, 0)
    col.objects.link(tree)


def build():
    # Senza interfaccia si lavora nella scena corrente; in un Blender aperto in una scena a parte,
    # per non toccare quella di chi lo sta usando.
    if bpy.app.background:
        scene = bpy.context.scene
    else:
        scene = bpy.data.scenes.get('Ceresio') or bpy.data.scenes.new('Ceresio')
        bpy.context.window.scene = scene
    models_col = collection(scene, 'Modelli')
    preview_col = collection(scene, 'Anteprima')
    models = {name: make(models_col) for name, make in FACADE_PARTS.items()}
    models['albero'] = make_tree(models_col)
    make_preview(preview_col, models)
    # I modelli veri restano in fila dietro il muro di prova. La posizione dell'oggetto non conta:
    # src/facade.ts e src/trees.ts usano solo la geometria, che ha l'origine dove serve.
    for i, obj in enumerate(models.values()):
        obj.location = (i * 3.5, 14.0, 3.0 if obj.name != 'albero' else 0.0)
    if not any(o.type == 'LIGHT' for o in scene.objects):
        sun = bpy.data.objects.new('Sole', bpy.data.lights.new('Sole', 'SUN'))
        sun.data.energy = 4.0
        sun.rotation_euler = (math.radians(55), 0, math.radians(-35))
        scene.collection.objects.link(sun)
    for name, obj in models.items():
        print(f'{name}: {sum(len(p.vertices) - 2 for p in obj.data.polygons)} triangoli')
    return models


def export(only=None):
    """Scrive i due file, o solo quello indicato da `only`."""
    scene = bpy.context.scene
    if 'Modelli' not in scene.collection.children:
        raise RuntimeError('La scena attiva non contiene i modelli: esegui build() e resta in quella scena')
    out = os.path.join(ROOT, 'src', 'models')
    os.makedirs(out, exist_ok=True)
    files = {'albero.glb': ['albero'], 'facciata.glb': list(FACADE_PARTS)}
    for file, names in files.items():
        if only and file != only:
            continue
        for obj in scene.objects:
            obj.select_set(obj.name in names)
        bpy.context.view_layer.objects.active = scene.objects[names[0]]
        bpy.context.view_layer.update()
        bpy.ops.export_scene.gltf(
            filepath=os.path.join(out, file),
            export_format='GLB',
            use_selection=True,
            use_active_scene=True,  # in un Blender aperto le altre scene hanno i loro oggetti selezionati
            export_yup=True,
            export_apply=False,
            export_normals=True,
            export_texcoords=True,
            export_materials='NONE',
            export_vertex_color='ACTIVE',
            export_all_vertex_colors=False,
            export_attributes=True,
            export_animations=False,
            export_cameras=False,
            export_lights=False,
        )
        print('esportato', os.path.join(out, file))


if __name__ == '__main__' and bpy.app.background:
    build()
    export()
