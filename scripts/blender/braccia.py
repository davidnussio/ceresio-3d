"""Ricostruisce le braccia della Persona con le mani unite, nelle coordinate del suo .blend.

blender -b --factory-startup models/man-in-suit-animato.blend -P scripts/blender/braccia.py
"""
import math
from pathlib import Path

import bmesh
import bpy
from mathutils import Quaternion, Vector

source = Path(bpy.data.filepath)
if source.name != 'man-in-suit-animato.blend':
    raise ValueError('Apri models/man-in-suit-animato.blend prima di eseguire lo script')
ROOT = source.parent
body = bpy.data.objects['Persona']
rig = bpy.data.objects['Scheletro']
scene = bpy.context.scene
rig.data.pose_position = 'REST'
sides = {'Dx': -1, 'Sx': 1}


def active(obj):
    bpy.ops.object.select_all(action='DESELECT')
    obj.select_set(True)
    bpy.context.view_layer.objects.active = obj


def point(x, y, z):
    """Millimetri, asse X lungo la linea delle spalle, Y verso la schiena."""
    return Vector((20 + .98*x + .2*y, 43 - .2*x + .98*y, z)) * .001


def material(name, rgb, roughness):
    mat = bpy.data.materials.new(name)
    shader = mat.node_tree.nodes.get('Principled BSDF')
    shader.inputs['Base Color'].default_value = (*rgb, 1)
    shader.inputs['Roughness'].default_value = roughness
    mat.diffuse_color = (*rgb, 1)
    return mat


wool = material('Lana', (.039, .038, .048), .79)
shirt = material('Cotone', (.79, .81, .85), .72)
horn = material('Bottoni', (.021, .02, .027), .36)
skin = material('Mani', (.56, .35, .255), .55)


def surface(name, rings, mat):
    """Superficie chiusa di sezioni trasversali, coi due fondi."""
    n = len(rings[0])
    faces = [list(reversed(range(n)))]
    for j in range(1, len(rings)):
        for i in range(n):
            a = (j - 1)*n + i
            b = (j - 1)*n + (i + 1) % n
            faces.append((a, b, b+n, a+n))
    faces.append(list(range((len(rings)-1)*n, len(rings)*n)))
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata([p for r in rings for p in r], [], faces)
    mesh.materials.append(mat)
    bm = bmesh.new()
    bm.from_mesh(mesh)
    bmesh.ops.recalc_face_normals(bm, faces=list(bm.faces))
    bm.to_mesh(mesh)
    bm.free()
    for p in mesh.polygons:
        p.use_smooth = True
    obj = bpy.data.objects.new(name, mesh)
    scene.collection.objects.link(obj)
    return obj


def angles(n):
    return [math.tau*i/n for i in range(n)]


def torso():
    # Ritaglia l'inviluppo della giacca. Dove prima passavano gli avambracci
    # il solido d'intersezione fornisce anche il tessuto mancante.
    def profile(v):
        return math.copysign(abs(v) ** .82, v)

    rings = []
    for z, width, depth, back in [
            (-50, 600, 600, 600), (1040, 600, 600, 600),
            (1070, 216, 182, 200), (1080, 194, 165, 170),
            *[(z, 175+6*((z-1190)/90)**2, 153+7*((z-1190)/90)**2, 150) for z in range(1090,1231,6)],
            (1240, 177, 178, 150), (1290, 181, 193, 156),
            (1360, 191, 192, 170), (1420, 200, 188, 178),
            (1480, 207, 183, 175), (1530, 215, 186, 180),
            (1600, 300, 300, 300), (2050, 300, 300, 300)]:
        rings.append([point(width*profile(math.cos(t)), (depth if math.sin(t) < 0 else back)*profile(math.sin(t)), z)
                      for t in angles(144)])
    body.data.materials.append(wool)

    def boolean(slices, operation):
        core = surface('Taglio', slices, wool)
        active(body)
        cut = body.modifiers.new('Giacca', 'BOOLEAN')
        cut.operation = operation
        cut.solver = 'EXACT'
        cut.material_mode = 'TRANSFER'
        cut.object = core
        bpy.ops.object.modifier_move_to_index(modifier=cut.name, index=0)
        bpy.ops.object.modifier_apply(modifier=cut.name)
        bpy.data.objects.remove(core, do_unlink=True)

    # Prima riempi le rientranze fra i polsini e il petto, poi taglia:
    # il tessuto sotto le mani diventa una superficie continua.
    lining = []
    for z, width, depth in [(1060, 120, 100), (1098, 186, 167), (1220, 184, 161), (1242, 140, 110)]:
        lining.append([point(width*profile(math.cos(t)), -30 + (depth-30)*profile(math.sin(t)), z)
                       for t in angles(80)])
    boolean(lining, 'UNION')
    boolean(rings, 'INTERSECT')
    # I nuovi lati della giacca devono seguire il torace anche in corrispondenza dei gomiti.
    groups = body.vertex_groups
    # Nessun vertice del busto deve conservare influenze delle vecchie maniche,
    # neppure sotto il bordo delle tasche. Raccordo graduale con i pesi dei pantaloni.
    for group in list(groups):
        if group.name.startswith(('Avambraccio', 'Braccio', 'Mani')):
            groups.remove(group)
    for v in body.data.vertices:
        z = v.co.z
        if z < .84 or z > 1.60:
            continue
        influence = min(1, (z-.84)/.23, (1.60-z)/.07)
        original = [(g.group, g.weight) for g in v.groups]
        total = sum(w for _, w in original) or 1
        for index, w in original:
            groups[index].remove([v.index])
            if influence < 1:
                groups[index].add([v.index], (1-influence)*w/total, 'REPLACE')
        for low, high, a, b in [(0, 1.02, 'Bacino', 'Bacino'), (1.02, 1.14, 'Bacino', 'Schiena'),
                                (1.14, 1.29, 'Schiena', 'Torace'), (1.29, 1.47, 'Torace', 'Petto'),
                                (1.47, 1.61, 'Petto', 'Petto')]:
            if low <= z < high:
                w = (z-low)/(high-low)
                groups[a].add([v.index], influence*(1-w), 'ADD')
                groups[b].add([v.index], influence*w, 'ADD')
                break


def finish_jacket():
    bm = bmesh.new()
    bm.from_mesh(body.data)
    # Raccorda la stoffa ai bordi dell'inserto.
    patch = set()
    for face in bm.faces:
        x, y, z = face.calc_center_median()
        if 1.092 < z < 1.234 and .2*(x-.020)+.98*(y-.043) < -.05:
            face.material_index = 1
            patch.update(face.verts)
    for v in patch:
        x, y, z = v.co
        u = (.98*(x-.02) - .2*(y-.043)) * 1000
        if abs(u) < 170:
            h = z*1000 - 1200
            depth = (154+8*(h/110)**2)*(1-(abs(u)/181)**2.4)**(1/2.4)
            # Sovrapposizione dei lembi e piccole pieghe che convergono al bottone.
            depth += 6*math.exp(-((u+16-.17*h)/5)**2)
            depth += 3*math.sin((h-.28*abs(u))/9)*math.exp(-((h-.28*abs(u))/21)**2)
            depth += 2*math.sin((h+.55*abs(u))/11)*math.exp(-((h+.55*abs(u))/28)**2)
            depth += 1.8*math.sin(u/8 + h/80)
            t = min(1, max(0, (z-1.079)/.026), max(0, (1.248-z)/.027))
            v.co = v.co.lerp(point(u, -depth, z*1000), t)
    for _ in range(5):
        bmesh.ops.smooth_vert(bm, verts=list(patch), factor=.3, use_axis_x=True, use_axis_y=True, use_axis_z=True)
    bm.to_mesh(body.data)
    bm.free()


def join(parts):
    active(parts[0])
    for obj in parts:
        obj.select_set(True)
    bpy.ops.object.join()
    return parts[0]


def button(origin, normal, radius, name):
    u = normal.orthogonal().normalized()
    v = normal.cross(u).normalized()
    return surface(name, [[origin + radius*(h*normal + r*(math.cos(t)*u + math.sin(t)*v))
                           for t in angles(16)] for h, r in [(-.3,.87), (-.1,1), (.15,.96), (.21,.8), (.12,.64)]], horn)


torso()
finish_jacket()
fastener = button(point(-8,-157,1200), Vector((-.2,-.98,0)), .011, 'Bottone')
for name, weight in [('Torace', .40), ('Schiena', .60)]:
    fastener.vertex_groups.new(name=name).add(range(len(fastener.data.vertices)), weight, 'REPLACE')
join([body, fastener])


def hand(side):
    """Palmo, pollice opponibile e quattro dita a riposo, leggermente flesse."""
    def section(z, x, y, rx, ry):
        return [point(side*(285 + x + rx*math.cos(t)), -33 + y + ry*math.sin(t), z) for t in angles(20)]

    palm = surface('Mano', [section(*r) for r in [
        (941, 0, 6, 22, 31), (910, 0, 0, 22, 32), (886, 1, -1, 23, 41),
        (865, 3, -3, 21, 44), (840, 5, -5, 17, 43), (828, 4, -8, 14, 39),
        (822, 3, -12, 10, 29)]], skin)
    thumb = surface('Pollice', [section(*r) for r in [
        (900, -4,-16,11,10), (884,-10,-28,16,16), (866,-16,-41,15,14),
        (849,-20,-52,12,12), (826,-25,-58,10,10), (820,-26,-58,8,8), (817,-26,-58,3,3)]], skin)
    fingers = [palm, thumb]
    for i, length in enumerate([84, 91, 85, 69]):
        rings = []
        for u, dx, rad in [(0,0,12), (.22,2,11), (.42,0,10), (.53,-1,10), (.72,-6,9),
                           (.82,-9,9), (.94,-15,8), (.98,-17,6), (1,-18,3)]:
            r = rad * (1-.055*i)
            rings.append(section(842-u*length, 4+dx*(.75+.27*i), (i-1.5)*(21+u*2)-5, r, r))
        fingers.append(surface('Dito', rings, skin))
    hand = join(fingers)
    hand.data.remesh_voxel_size = .0026
    bpy.ops.object.voxel_remesh()
    smooth = hand.modifiers.new('Pelle', 'SMOOTH')
    smooth.iterations = 6
    bpy.ops.object.modifier_apply(modifier=smooth.name)
    decimate = hand.modifiers.new('Dettaglio', 'DECIMATE')
    decimate.ratio = .135
    bpy.ops.object.modifier_apply(modifier=decimate.name)
    for face in hand.data.polygons:
        face.use_smooth = True
    return hand


def sleeve(side):
    # Sezioni dalla spalla al polso, con pieghe oblique concentrate sul gomito.
    rings = []
    profile = [(1543,191,22,9,17), (1539,199,22,30,48), (1524,206,22,39,64),
               (1502,213,21,49,77), (1470,218,19,57,83), (1410,229,17,61,82),
               (1340,243,14,62,73), (1270,256,14,60,69), (1200,266,17,57,66),
               (1160,270,14,56,64), (1100,275,4,54,61), (1020,281,-10,49,55),
               (952,285,-23,46,52), (945,285,-24,46,51), (943,285,-24,44,49)]
    for a, b in zip(profile, profile[1:]):
        count = math.ceil((a[0]-b[0])/7)
        for i in range(count):
            z, x, y, rx, ry = [p+(q-p)*i/count for p, q in zip(a, b)]
            ring = []
            for t in angles(36):
                fold = 0
                for h, slope, amount in [(1360,-39,3.3), (1310,48,4.5), (1250,-58,6), (1215,42,5),
                                         (1172,-18,4), (1134,-27,3.3), (995,16,1.6)]:
                    u = (z-h + slope*math.sin(t) + 14*math.cos(2*t+side+h*.01))/10
                    fold += amount*(math.exp(-((u+1.2)/1.5)**2) - math.exp(-u*u))
                fold += 1.7*math.cos(5*t + z*.012) + .7*math.sin(9*t - z*.008)
                ring.append(point(side*(x + (rx+fold)*math.cos(t)), y + (ry+fold)*math.sin(t), z))
            rings.append(ring)
    coat = surface('Manica', rings, wool)
    cuff = surface('Polsino', [[point(side*(285+rx*math.cos(t)), y+ry*math.sin(t), z)
                               for t in angles(32)] for z,y,rx,ry in [(955,-23,39,44), (927,-28,38,43), (925,-28,37,42)]], shirt)
    buttons = [button(point(side*324,-2+i*3,960+i*17), Vector((side*.93,.38-side*.2,0)).normalized(),
                      .0075, 'Bottone') for i in range(4)]
    return join([coat, cuff, *buttons, hand(side)])


def smoothstep(x):
    x = min(1, max(0, x))
    return x*x*(3-2*x)


arms = []
for suffix, side in sides.items():
    obj = sleeve(side)
    obj.name = obj.data.name = 'Braccio' + suffix + '_mesh'
    arms.append(obj)
    obj.parent = rig
    obj.modifiers.new('Scheletro', 'ARMATURE').object = rig
    shoulder, arm, forearm, wrist = [obj.vertex_groups.new(name=part+suffix)
                                     for part in ['Spalla', 'Braccio', 'Avambraccio', 'Mano']]
    for v in obj.data.vertices:
        z = v.co.z
        if z > 1.4:
            a, b, w = arm, shoulder, .42*smoothstep((z-1.42)/.12)
        elif z > 1.02:
            a, b, w = forearm, arm, smoothstep((z-1.116)/.14)
        else:
            a, b, w = wrist, forearm, smoothstep((z-.893)/.032)
        if w < 1:
            a.add([v.index], 1-w, 'REPLACE')
        if w > 0:
            b.add([v.index], w, 'REPLACE')


def skeleton():
    # Conserva le sei azioni e l'IK dei piedi. Il vecchio vincolo ad un unico
    # bersaglio Mani trascinerebbe di nuovo entrambi i polsi verso la cravatta.
    for action in bpy.data.actions:
        curves = action.layers[0].strips[0].channelbag(action.slots[0]).fcurves
        for curve in list(curves):
            if '["Mani"]' in curve.data_path:
                curves.remove(curve)
            elif action.name == 'Saluta' and 'rotation_quaternion' in curve.data_path:
                # Resta un accenno dell'inchino, con gli occhi rivolti a chi saluta.
                for key in curve.keyframe_points:
                    key.co.y = .16*key.co.y + (.84 if curve.array_index == 0 else 0)
                curve.update()
    for suffix in sides:
        constraints = rig.pose.bones['Avambraccio'+suffix].constraints
        constraints.remove(constraints['IK'])
    active(rig)
    bpy.ops.object.mode_set(mode='EDIT')
    bones = rig.data.edit_bones
    for name in ['PolsoDx', 'PolsoSx', 'Mani']:
        bones.remove(bones[name])
    for suffix, side in sides.items():
        shoulder = bones['Spalla'+suffix]
        arm = bones['Braccio'+suffix]
        forearm = bones['Avambraccio'+suffix]
        wrist = bones.new('Mano'+suffix)
        shoulder.tail = arm.head = point(side*212, 21, 1485)
        arm.tail = forearm.head = point(side*267, 18, 1185)
        forearm.tail = wrist.head = point(side*285, -30, 913)
        wrist.tail = point(side*288, -38, 822)
        wrist.parent = forearm
        wrist.use_connect = True
    bpy.ops.object.mode_set(mode='OBJECT')
    rig.data.pose_position = 'POSE'


def gesture(clip, t, side):
    """Angoli in radianti: slancio, apertura, flessione del gomito, torsione e saluto."""
    beat = math.tau*t
    s = math.sin(beat)*side
    if clip == 'Cammina':
        return (.31*s+.04, .05, -.18+.09*s, .10, .04*s)
    if clip == 'Saluta' and side < 0:
        up = smoothstep((t-.04)/.24)*smoothstep((.96-t)/.27)
        wave = math.sin(beat*4)*up
        return (-1.17*up, .06+.53*up, -.1-1.59*up, -1.49*up, .41*wave)
    if clip in ('Balla', 'CantaBalla'):
        beat *= 2 if clip == 'CantaBalla' else 1
        swing = side*math.sin(beat*2)
        return (-.19+.36*swing, .39+.17*math.sin(beat*4), -.84+.43*swing, -.26, .12*swing)
    if clip == 'Canta':
        return (-.16-.18*s, .20+.09*s, -.55-.32*s, -.22, .09*s)
    return (.02*s, .035+.015*math.cos(beat), -.07+.02*s, .07, .02*s)


def animate():
    # Espressione degli angoli nel sistema locale di ogni osso, indipendente dal roll.
    x = Vector((.98, -.2, 0)).normalized()
    y = Vector((.2, .98, 0)).normalized()
    z = Vector((0, 0, 1))
    for action in bpy.data.actions:
        curves = action.layers[0].strips[0].channelbag(action.slots[0]).fcurves
        frames = int(action.frame_range[1])-1
        for suffix, side in sides.items():
            samples = [gesture(action.name, i/frames if i < frames else 0, side) for i in range(frames+1)]
            rotations = {
                'Braccio': [Quaternion(y, -side*b) @ Quaternion(x, a) for a,b,_,_,_ in samples],
                'Avambraccio': [Quaternion(x, c) for _,_,c,_,_ in samples],
                'Mano': [Quaternion(y, d) @ Quaternion(z, side*r) for _,_,_,r,d in samples],
            }
            if action.name == 'Saluta' and side < 0:
                for i, (a, b, c, r, d) in enumerate(samples):
                    # Gomito verso l'esterno, avambraccio quasi verticale e palmo in avanti.
                    upper = Quaternion(x, a) @ Quaternion(y, b)
                    lower = Quaternion(y, .06 + d*.24) @ Quaternion(x, a+c) @ Quaternion(z, -.40*r)
                    rotations['Braccio'][i] = upper
                    rotations['Avambraccio'][i] = upper.inverted() @ lower
                    rotations['Mano'][i] = lower.inverted() @ Quaternion(y, d) @ Quaternion(x, a+c) @ Quaternion(z, -.65*r)
            for part, quats in rotations.items():
                bone = rig.pose.bones[part+suffix]
                bone.rotation_mode = 'QUATERNION'
                basis = bone.bone.matrix_local.to_quaternion()
                local = [basis.inverted() @ q @ basis for q in quats]
                for k in range(4):
                    curve = curves.new(bone.path_from_id('rotation_quaternion'), index=k)
                    curve.keyframe_points.add(len(local))
                    for i, q in enumerate(local):
                        key = curve.keyframe_points[i]
                        key.co = (i+1, q[k])
                        key.interpolation = 'LINEAR'
                    curve.update()


skeleton()
animate()
scene.frame_set(1)


def export():
    for obj in [body, *arms]:
        active(obj)
        bpy.ops.object.vertex_group_limit_total(group_select_mode='ALL', limit=4)
        bpy.ops.object.vertex_group_normalize_all(lock_active=False)
        assert all(abs(sum(g.weight for g in v.groups)-1) < 1e-4 for v in obj.data.vertices), obj.name
    active(rig)
    for obj in [body, *arms]:
        obj.select_set(True)
    path = ROOT / 'man-in-suit-braccia'
    bpy.ops.wm.save_as_mainfile(filepath=str(path.with_suffix('.blend')), compress=True)
    # Le braccia mantengono oggetti separati. Nel GLB basta un materiale
    # con colori per vertice per ciascuna, anche per bottoni e polsini.
    plain = material('Maniche', (1, 1, 1), .68)
    for obj in arms:
        mesh = obj.data
        colors = mesh.color_attributes.new(name='Col', type='BYTE_COLOR', domain='POINT')
        for face in mesh.polygons:
            rgb = mesh.materials[face.material_index].diffuse_color
            for i in face.vertices:
                colors.data[i].color = rgb
        mesh.materials.clear()
        mesh.materials.append(plain)
    # Le tangenti della normal map richiedono facce triangolari.
    bm = bmesh.new()
    bm.from_mesh(body.data)
    bmesh.ops.triangulate(bm, faces=[f for f in bm.faces if len(f.verts) > 3])
    bm.to_mesh(body.data)
    bm.free()
    for name, size in [('Persona_Normale', 2048), ('Persona_ORM', 1024)]:
        bpy.data.images[name].scale(size, size)
    bpy.ops.export_scene.gltf(
        filepath=str(path.with_suffix('.glb')), use_selection=True,
        export_def_bones=True, export_animation_mode='NLA_TRACKS',
        export_reset_pose_bones=True, export_anim_slide_to_zero=True,
        export_armature_object_remove=True, export_tangents=True,
        export_meshopt_compression_enable=True, export_vertex_color='ACTIVE',
        export_image_format='WEBP', export_image_quality=84,
    )


export()
