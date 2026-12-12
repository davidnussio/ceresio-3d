"""
Modelli di Lugano 3D fatti in Blender: un albero e gli elementi di facciata (finestra,
porta-finestra, persiane aperte e chiuse, balcone). Sono piccoli e ripetuti migliaia di volte: pochi triangoli,
niente texture, il colore sta nei vertici.

Uso, da riga di comando (costruisce ed esporta in src/models):
    blender -b -P scripts/blender/modelli.py

In un Blender aperto (console Python, o il server MCP):
    CERESIO_ROOT = '/percorso/di/ceresio-3d'
    exec(open(CERESIO_ROOT + '/scripts/blender/modelli.py').read())
    build()      # scena «Ceresio» con i modelli in fila e un'anteprima su un muro di prova
    export()     # src/models/albero.glb e facciata.glb

Convenzioni, uguali a quelle di src/facade.ts e src/trees.ts:
  - metri; Z in alto; il muro è il piano Y = 0 e l'esterno è verso -Y (in glTF diventa +Z);
  - l'origine di ogni elemento di facciata è il centro dell'apertura della finestra dipinta dallo
    shader degli edifici (src/buildingLod.ts): cella di 2.8 x 3.05 m, apertura dal 29 al 71 % in
    larghezza e dal 30 all'80 % in altezza; la porta-finestra dei balconi parte dal 3 %;
  - colori dei vertici in lineare (attributo «Col»); le persiane sono quasi bianche, il colore lo
    mette l'istanza;
  - albero: fogliame con UV al centro della texture (pieno) per le masse e 0..1 per i ciuffi,
    attributo «_bark» a 1 su tronco e rami. Le normali le ricalcola src/trees.ts.
"""

import math
import os
import random

import bpy
from mathutils import Vector, noise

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


def srgb(r, g, b):
    return (r**2.2, g**2.2, b**2.2, 1.0)


STONE = srgb(0.76, 0.74, 0.70)
FRAME = srgb(0.93, 0.93, 0.91)
CONCRETE = srgb(0.72, 0.71, 0.68)
IRON = srgb(0.20, 0.21, 0.22)
LEAF = srgb(0.30, 0.42, 0.20)
BARK = srgb(0.30, 0.24, 0.19)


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
            self.colors.append(color)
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

    def object(self, name, collection):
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
    attribute = nodes.new('ShaderNodeVertexColor')
    attribute.layer_name = 'Col'
    mat.node_tree.links.new(attribute.outputs['Color'], bsdf.inputs['Base Color'])
    bsdf.inputs['Roughness'].default_value = 0.85
    return mat


# ---------------------------------------------------------------- facciata


def surround(b, z0, sill_depth, sill_height):
    """Cornice in pietra attorno a un'apertura che va da z0 alla cima della finestra."""
    for side in (-1, 1):
        xa, xb = sorted((side * HW, side * (HW + 0.10)))
        b.wall_box(xa, xb, z0, HH, 0.06, STONE, skip='-z+z')
    b.wall_box(-HW - 0.14, HW + 0.14, HH, HH + 0.16, 0.075, STONE)
    b.wall_box(-HW - 0.16, HW + 0.16, z0 - sill_height, z0, sill_depth, STONE)


def casement(b, z0, transom=None):
    """Telaio del serramento: profili sul bordo dell'apertura, un montante al centro, a 2 cm dal muro."""
    d = 0.022
    w = 0.055
    b.panel(-HW, -HW + w, z0, HH, d, FRAME)
    b.panel(HW - w, HW, z0, HH, d, FRAME)
    b.panel(-HW + w, HW - w, HH - w, HH, d, FRAME)
    b.panel(-HW + w, HW - w, z0, z0 + w, d, FRAME)
    b.panel(-0.03, 0.03, z0 + w, HH - w, d, FRAME)
    if transom is not None:
        b.panel(-HW + w, -0.03, transom, transom + 0.05, d, FRAME)
        b.panel(0.03, HW - w, transom, transom + 0.05, d, FRAME)


def make_window(collection):
    b = Builder()
    surround(b, -HH, 0.15, 0.07)
    casement(b, -HH)
    return b.object('finestra', collection)


def make_door(collection):
    """Porta-finestra dei balconi: stessa larghezza, fino al pavimento, con un sopraluce."""
    b = Builder()
    surround(b, DOOR_Z0, 0.10, 0.04)
    casement(b, DOOR_Z0, transom=HH - 0.48)
    return b.object('porta', collection)


def leaf(b, at, width, z0, z1, flip):
    """Fronte di un battente: telaio e lamelle a fasce chiare e scure. `at(u, z)` dà il punto sul battente."""
    stile = 0.05
    slats = 13

    def quad(u0, u1, za, zb, shade):
        points = [at(u0, za), at(u1, za), at(u1, zb), at(u0, zb)]
        if flip:
            points.reverse()  # la faccia guarda sempre fuori dal muro
        b.face(points, (shade, shade, shade, 1.0))

    quad(0, stile, z0, z1, 0.90)
    quad(width - stile, width, z0, z1, 0.90)
    quad(stile, width - stile, z0, z0 + stile, 0.90)
    quad(stile, width - stile, z1 - stile, z1, 0.90)
    step = (z1 - z0 - 2 * stile) / slats
    for i in range(slats):
        za = z0 + stile + i * step
        quad(stile, width - stile, za, za + step, 0.82 if i % 2 else 0.50)


def make_shutters(collection):
    """Persiane aperte, ripiegate sul muro ai lati della finestra."""
    b = Builder()
    width = 0.57
    thick = 0.03
    z0, z1 = -HH + 0.01, HH - 0.01
    for side in (-1, 1):
        x_hinge = HW + 0.105

        def at(u, z, back=False):
            # il battente si scosta un po' dal muro verso il bordo libero
            depth = 0.066 + 0.04 * (u / width) - (thick if back else 0.0)
            return (side * (x_hinge + u), -depth, z)

        leaf(b, at, width, z0, z1, side < 0)
        # spessore: bordo libero, sopra e sotto
        edges = [
            [at(width, z0), at(width, z0, True), at(width, z1, True), at(width, z1)],
            [at(0, z1), at(width, z1), at(width, z1, True), at(0, z1, True)],
            [at(0, z0), at(0, z0, True), at(width, z0, True), at(width, z0)],
        ]
        for points in edges:
            if side < 0:
                points.reverse()
            b.face(points, (0.7, 0.7, 0.7, 1.0))
    return b.object('persiane', collection)


def make_closed_shutters(collection):
    """Persiane (o tapparelle) chiuse: due battenti dentro la cornice, davanti al serramento."""
    b = Builder()
    z0, z1 = -HH + 0.005, HH - 0.005
    for side in (-1, 1):

        def at(u, z):
            return (side * (0.004 + u), -0.04, z)

        leaf(b, at, HW - 0.004, z0, z1, side < 0)
    return b.object('persiane-chiuse', collection)


def make_balcony(collection):
    """Balcone: soletta su due mensole e ringhiera di ferro a bacchette."""
    b = Builder()
    half = 1.05
    depth = 1.0
    top = FLOOR + 0.05
    b.wall_box(-half, half, top - 0.16, top, depth, CONCRETE)
    for x in (-0.72, 0.72):
        # mensola: un cuneo sotto la soletta
        x0, x1 = x - 0.06, x + 0.06
        za, zb = top - 0.16, top - 0.42
        b.face([(x0, 0, za), (x0, 0, zb), (x0, -0.62, za)], CONCRETE)
        b.face([(x1, 0, za), (x1, -0.62, za), (x1, 0, zb)], CONCRETE)
        b.face([(x0, 0, zb), (x1, 0, zb), (x1, -0.62, za), (x0, -0.62, za)], CONCRETE)

    rail = 1.0
    r0, r1 = top + 0.07, top + 0.10  # corrente basso
    t0, t1 = top + rail - 0.045, top + rail  # corrimano
    e = half - 0.02
    front = depth - 0.02
    # correnti: davanti e sui due fianchi
    for za, zb, w in ((r0, r1, 0.03), (t0, t1, 0.05)):
        b.box(-e, e, -front, -front + w, za, zb, IRON, skip='-x+x')
        for side in (-1, 1):
            xa, xb = sorted((side * e, side * (e - w)))
            b.box(xa, xb, -front + w, 0.0, za, zb, IRON, skip='-y+y')
    # montanti d'angolo
    for side in (-1, 1):
        xa, xb = sorted((side * e, side * (e - 0.04)))
        b.box(xa, xb, -front, -front + 0.04, top, t0, IRON, skip='-z+z')
    # bacchette
    bar = 0.018
    spacing = 0.14
    count = int((2 * e - 0.1) / spacing)
    for i in range(1, count):
        x = -e + 0.05 + i * (2 * e - 0.1) / count
        b.box(x - bar / 2, x + bar / 2, -front + 0.006, -front + 0.006 + bar, r1, t0, IRON, skip='-z+z')
    count = int((front - 0.05) / spacing)
    for side in (-1, 1):
        for i in range(1, count + 1):
            y = -front + 0.02 + i * (front - 0.05) / (count + 1)
            xa, xb = sorted((side * (e - 0.006), side * (e - 0.006 - bar)))
            b.box(xa, xb, y - bar / 2, y + bar / 2, r1, t0, IRON, skip='-z+z')
    return b.object('balcone', collection)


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


def make_preview(col, models):
    """Un muro di prova, tre piani per tre finestre, con le aperture dipinte come nello shader."""
    b = Builder()
    wall = srgb(0.84, 0.76, 0.56)
    glass = srgb(0.20, 0.24, 0.28)
    cols, rows = 3, 3
    b.face([(0, 0, 0), (cols * CELL_W, 0, 0), (cols * CELL_W, 0, rows * CELL_H + 0.6), (0, 0, rows * CELL_H + 0.6)], wall)
    b.face([(-6, -9, 0), (cols * CELL_W + 6, -9, 0), (cols * CELL_W + 6, 0, 0), (-6, 0, 0)], srgb(0.45, 0.45, 0.43))
    for cy in range(rows):
        for cx in range(cols):
            door = cx == 1 and cy > 0
            x = (cx + 0.5) * CELL_W
            z = (cy + 0.55) * CELL_H
            z0 = z + (DOOR_Z0 if door else -HH)
            b.panel(x - HW, x + HW, z0, z + HH, 0.002, glass)
            names = ['porta', 'balcone'] if door else ['finestra'] + (['persiane'] if cx == 0 else ['persiane-chiuse'] if cy == 1 else [])
            for name in names:
                copy = bpy.data.objects.new(f'{name}.{cx}{cy}', models[name].data)
                copy.location = (x, 0, z)
                col.objects.link(copy)
    b.object('muro', col)
    tree = bpy.data.objects.new('albero.anteprima', models['albero'].data)
    tree.location = (cols * CELL_W + 5.0, -4.5, 0)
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
    models = {
        'finestra': make_window(models_col),
        'porta': make_door(models_col),
        'persiane': make_shutters(models_col),
        'persiane-chiuse': make_closed_shutters(models_col),
        'balcone': make_balcony(models_col),
        'albero': make_tree(models_col),
    }
    make_preview(preview_col, models)
    # I modelli veri restano in fila dietro il muro di prova. La posizione dell'oggetto non conta:
    # src/facade.ts e src/trees.ts usano solo la geometria, che ha l'origine dove serve.
    for i, obj in enumerate(models.values()):
        obj.location = (i * 3.5, 8.0, 3.0 if obj.name != 'albero' else 0.0)
    if not any(o.type == 'LIGHT' for o in scene.objects):
        sun = bpy.data.objects.new('Sole', bpy.data.lights.new('Sole', 'SUN'))
        sun.data.energy = 4.0
        sun.rotation_euler = (math.radians(55), 0, math.radians(-35))
        scene.collection.objects.link(sun)
    for name, obj in models.items():
        print(f'{name}: {sum(len(p.vertices) - 2 for p in obj.data.polygons)} triangoli')
    return models


def export():
    scene = bpy.context.scene
    if 'Modelli' not in scene.collection.children:
        raise RuntimeError('La scena attiva non contiene i modelli: esegui build() e resta in quella scena')
    out = os.path.join(ROOT, 'src', 'models')
    os.makedirs(out, exist_ok=True)
    files = {'albero.glb': ['albero'], 'facciata.glb': ['finestra', 'porta', 'persiane', 'persiane-chiuse', 'balcone']}
    for file, names in files.items():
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
