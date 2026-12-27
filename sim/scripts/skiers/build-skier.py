# Build one MakeHuman skier (body + every garment of the wardrobe) in Blender, headless, and
# export a GLB for the sim (sim/src/assets/skiers/<body>.glb; build.sh then meshopt-compresses
# it). Everything comes from cached sources: the MakeHuman base mesh, skin, eyes and brows are
# CC0 (MPFB's system assets), the clothes are the MakeHuman community assets in sources.json
# (fetched and installed by fetch.py).
#
#   Blender -b --python build-skier.py -- out.glb female|male [preview-dir]
#
# What it does, in order:
#   1. builds the human with MPFB (phenotype, Mixamo rig, eyes, brows, lashes; no hair: a
#      helmet or the knitted hat covers the head) wearing every garment at once;
#   2. fits the garments: each is pushed out of the body to a minimum gap (the puffer and the
#      hoodie are women's cuts: on the male body they're let out further), jackets out of the
#      trousers, the hat off the scalp;
#   3. deletes the skin every outfit covers (whatever jacket is chosen, or whatever trousers),
#      and the hands and feet (the sim's gloves and boots are drawn instead);
#   4. decimates each mesh, and adds a lighter copy of each (`<name>-lod1`) for far away;
#   5. bakes each garment's texture to grey shading (its broad light and dark, emblems and
#      prints blurred away) so the sim can tint it any colour;
#   6. writes what the sim needs to fit our helmet and goggles (eyes, crown, skull size) into
#      the scene's extras, and exports a WebP-textured GLB.
import bpy, bmesh, sys, os, json, re
import numpy as np
from mathutils import Vector
from mathutils.bvhtree import BVHTree

argv = sys.argv[sys.argv.index('--') + 1:]
out = argv[0]
sex = argv[1] if len(argv) > 1 else 'female'
preview = argv[2] if len(argv) > 2 else None
female = sex == 'female'

from bl_ext.user_default.mpfb.services.humanservice import HumanService
from bl_ext.user_default.mpfb.services.exportservice import ExportService

bpy.ops.wm.read_factory_settings(use_empty=True)

# Garment id (what the sim calls it) → MakeHuman clothes folder.
GARMENTS = {
    'jacket-puffer': 'elvs_puffer_jacket_2',
    'jacket-shell': f'rescueteam_jacket_{sex}',
    'jacket-hoodie': 'ladieshoodiedown1',
    'suit-race': f'elvs_race_suit_{sex}1',
    'pants-puffer': 'Elvs_winter_puffpant_l2',
    'pants-shell': f'rescueteam_pants_{sex}',
    'hat-beanie': 'knitted_hat_01',
}
UPPER = ['jacket-puffer', 'jacket-shell', 'jacket-hoodie', 'suit-race']
LOWER = ['pants-puffer', 'pants-shell', 'suit-race']
JACKETS = ['jacket-puffer', 'jacket-shell', 'jacket-hoodie']
PANTS = ['pants-puffer', 'pants-shell']
# Minimum gap to the skin (m), and how much further a women's cut is let out on the male body.
GAP = {'jacket-puffer': 0.012, 'jacket-shell': 0.008, 'jacket-hoodie': 0.006, 'suit-race': 0.004,
       'pants-puffer': 0.008, 'pants-shell': 0.006, 'hat-beanie': 0.004}
LET_OUT = {} if female else {'jacket-puffer': 0.012, 'jacket-hoodie': 0.008}
# Triangles kept (near, far).
TRIS = {'skin': (5200, 900), 'jacket-puffer': (7000, 1400), 'jacket-shell': (6000, 1200),
        'jacket-hoodie': (5000, 1000), 'suit-race': (7000, 1400), 'pants-puffer': (5500, 1000),
        'pants-shell': (4500, 900), 'hat-beanie': (1400, 300)}

info = HumanService._create_default_human_info_dict()
info['phenotype'].update({
    'gender': 0.0 if female else 1.0, 'age': 0.45, 'muscle': 0.55, 'weight': 0.5,
    'height': 0.55 if female else 0.62, 'proportions': 0.7,
    'race': {'caucasian': 0.8, 'asian': 0.1, 'african': 0.1},
})
info['rig'] = 'mixamo'
info['eyes'] = 'low-poly/low-poly.mhclo'
info['eyebrows'] = 'eyebrow010/eyebrow010.mhclo' if female else 'eyebrow001/eyebrow001.mhclo'
info['eyelashes'] = 'eyelashes01/eyelashes01.mhclo'
info['clothes'] = [f'{c}/{c}.mhclo' for c in GARMENTS.values()]
info['skin_mhmat'] = ('young_caucasian_female/young_caucasian_female.mhmat' if female
                      else 'young_caucasian_male/young_caucasian_male.mhmat')
info['skin_material_type'] = 'MAKESKIN'
info['eyes_material_type'] = 'MAKESKIN'
info['alternative_materials'] = {}
settings = HumanService.get_default_deserialization_settings()
settings['subdiv_levels'] = 0
basemesh = HumanService.deserialize_from_dict(info, settings)
rig = next(o for o in bpy.data.objects if o.type == 'ARMATURE')

# The clothes' own delete groups would each hide skin under *that* garment; with every garment
# on at once we work out what to delete ourselves (step 3).
for m in list(basemesh.modifiers):
    if m.type == 'MASK' and m.name.startswith('Delete.'):
        basemesh.modifiers.remove(m)
ExportService.bake_modifiers_remove_helpers(basemesh, bake_masks=True, bake_subdiv=False,
                                            remove_helpers=True)


def select_only(o):
    for x in bpy.context.selected_objects:
        x.select_set(False)
    bpy.context.view_layer.objects.active = o
    o.select_set(True)


meshes = [o for o in bpy.data.objects if o.type == 'MESH']
for o in meshes:
    if o.data.shape_keys:
        select_only(o)
        bpy.ops.object.shape_key_remove(all=True, apply_mix=True)
for o in list(meshes):
    if any(k in o.name.lower() for k in ('teeth', 'tongue')):
        bpy.data.objects.remove(o)
meshes = [o for o in bpy.data.objects if o.type == 'MESH']

garment = {}
for gid, folder in GARMENTS.items():
    key = folder.lower()
    hits = [o for o in meshes if o.name.lower().endswith('.' + key) or key in o.name.lower()]
    if not hits:
        # MPFB names the object after the mhclo's `name`, which can differ from its folder.
        mhclo = [o for o in meshes if o is not basemesh and o.name not in [g.name for g in garment.values()]]
        raise SystemExit(f'garment {gid} ({folder}) not found among {[o.name for o in mhclo]}')
    garment[gid] = hits[0]
    hits[0].name = gid
basemesh.name = 'skin'
eyes = next(o for o in meshes if 'low-poly' in o.name.lower())
eyes.name = 'eyes'
for o in meshes:
    n = o.name.lower()
    if 'eyebrow' in n:
        o.name = 'brows'
    elif 'eyelash' in n:
        o.name = 'lashes'


def world_coords(o):
    mw = o.matrix_world
    return np.array([tuple(mw @ v.co) for v in o.data.vertices], dtype=np.float64)


def set_world_coords(o, coords):
    inv = o.matrix_world.inverted()
    for v, c in zip(o.data.vertices, coords):
        v.co = inv @ Vector(c)
    o.data.update()


def bvh_of(o):
    bm = bmesh.new()
    bm.from_mesh(o.data)
    bm.transform(o.matrix_world)
    bm.normal_update()
    tree = BVHTree.FromBMesh(bm)
    bm.free()
    return tree


def neighbours(o):
    n = [[] for _ in o.data.vertices]
    for e in o.data.edges:
        a, b = e.vertices
        n[a].append(b)
        n[b].append(a)
    return n


def smooth_field(field, nb, iters, keep=0.5):
    f = field.copy()
    for _ in range(iters):
        avg = np.array([f[ns].mean(axis=0) if ns else f[i] for i, ns in enumerate(nb)])
        f = keep * f + (1 - keep) * avg
    return f


def push_out(o, under, gap, near=0.08, extra=0.0):
    """Move `o`'s vertices that are closer than `gap` to (or inside) `under` out along its
    normal, smoothly; `extra` lets the whole garment out by that much where it's near."""
    tree = bvh_of(under)
    co = world_coords(o)
    disp = np.zeros_like(co)
    for i, p in enumerate(co):
        loc, nrm, _, dist = tree.find_nearest(Vector(p), near)
        if loc is None:
            continue
        signed = (Vector(p) - loc).dot(nrm)
        want = gap + extra
        if signed < want:
            disp[i] = np.array(nrm) * (want - signed)
    nb = neighbours(o)
    smooth = smooth_field(disp, nb, 8)
    mag = np.linalg.norm(disp, axis=1)
    smag = np.linalg.norm(smooth, axis=1)
    disp = np.where((mag > smag)[:, None], disp, smooth)
    disp = smooth_field(disp, nb, 2, keep=0.7)
    set_world_coords(o, co + disp)
    moved = int((np.linalg.norm(disp, axis=1) > 0.001).sum())
    print(f'fit {o.name}: {moved}/{len(co)} vertices moved, max {np.linalg.norm(disp, axis=1).max()*100:.1f} cm')


# 2. Fit.
for gid, o in garment.items():
    push_out(o, basemesh, GAP[gid], extra=LET_OUT.get(gid, 0.0))
for j in JACKETS:
    for p in PANTS:
        push_out(garment[j], garment[p], 0.006, near=0.05)

# 3. Delete the skin every outfit covers, and the hands and feet.
trees = {gid: bvh_of(o) for gid, o in garment.items()}
skin = basemesh
mw = skin.matrix_world
nmat = mw.to_3x3().inverted().transposed()
names = {g.index: g.name for g in skin.vertex_groups}
HANDS_FEET = re.compile(r'(hand|thumb|index|middle|ring|pinky|foot|toe)', re.I)
kill = []
for v in skin.data.vertices:
    p = mw @ v.co
    n = (nmat @ v.normal).normalized()
    def covered(gid):
        hit = trees[gid].ray_cast(p + n * 0.002, n, 0.12)
        return hit[0] is not None
    gs = [(g.group, g.weight) for g in v.groups if g.weight > 0 and names.get(g.group, '').startswith('mixamorig')]
    dominant = names.get(max(gs, key=lambda kv: kv[1])[0], '') if gs else ''
    if HANDS_FEET.search(dominant) or all(covered(g) for g in UPPER) or all(covered(g) for g in LOWER):
        kill.append(v.index)
bm = bmesh.new()
bm.from_mesh(skin.data)
bm.verts.ensure_lookup_table()
bmesh.ops.delete(bm, geom=[bm.verts[i] for i in kill], context='VERTS')
bm.to_mesh(skin.data)
bm.free()
print(f'skin: deleted {len(kill)} covered / hand / foot vertices, {len(skin.data.vertices)} left')

# 6 (measured before decimation). The head, for fitting the helmet: in glTF axes (x right,
# y up, z toward the model's front... MakeHuman faces -Y in Blender, which glTF turns into +z).
def gl(v):
    return [v[0], v[2], -v[1]]


eye_co = world_coords(eyes)
eye_l = eye_co[eye_co[:, 0] > 0].mean(axis=0)
eye_r = eye_co[eye_co[:, 0] <= 0].mean(axis=0)
eye_mid = (eye_l + eye_r) / 2
sk = world_coords(skin)
head = sk[sk[:, 2] > eye_mid[2] - 0.03]
crown = head[:, 2].max()
band = head[(head[:, 2] > eye_mid[2] + 0.01) & (head[:, 2] < eye_mid[2] + 0.06)]
half_width = np.abs(band[:, 0] - eye_mid[0]).max()
front = band[:, 1].min()  # forehead (Blender -y is forward)
back = head[:, 1].max()
head_bone = rig.data.bones.get('mixamorig:Head')
hb = rig.matrix_world @ head_bone.head_local
fit = {
    'eyes': gl(eye_mid), 'crown': gl([eye_mid[0], eye_mid[1], crown]),
    'halfWidth': float(half_width), 'forehead': gl([eye_mid[0], front, eye_mid[2] + 0.03]),
    'back': gl([eye_mid[0], back, eye_mid[2] + 0.03]), 'headBone': gl(list(hb)),
}
print('HEAD', json.dumps(fit))

# 4. Decimate, with a light copy of each for far away.
def tris(o):
    return sum(len(p.vertices) - 2 for p in o.data.polygons)


def decimate(o, target):
    # Collapse stalls on seams and separate pieces: go again until it's near the target.
    for _ in range(6):
        have = tris(o)
        if have <= target * 1.05:
            return
        select_only(o)
        mod = o.modifiers.new('dec', 'DECIMATE')
        mod.ratio = max(0.05, target / have)
        mod.use_collapse_triangulate = True
        while o.modifiers[0].name != 'dec':
            bpy.ops.object.modifier_move_up(modifier='dec')
        bpy.ops.object.modifier_apply(modifier='dec')
        if tris(o) >= have * 0.98:
            return


parts = {'skin': skin, **garment}
for name, o in list(parts.items()):
    near, far = TRIS[name]
    lod = o.copy()
    lod.data = o.data.copy()
    bpy.context.collection.objects.link(lod)
    lod.name = f'{name}-lod1'
    # Far away, seams don't matter: weld them so the decimator can collapse across them.
    bm = bmesh.new()
    bm.from_mesh(lod.data)
    bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=0.003)
    # Edges shared by 3+ faces (the quilted garments' baffles) stop the collapse: split them.
    bmesh.ops.split_edges(bm, edges=[e for e in bm.edges if len(e.link_faces) > 2])
    bm.to_mesh(lod.data)
    bm.free()
    decimate(o, near)
    decimate(lod, far)


# 5. Materials.
def image_of(mat, *want):
    if not mat or not mat.node_tree:
        return None
    imgs = [n.image for n in mat.node_tree.nodes if n.type == 'TEX_IMAGE' and n.image]
    for i in imgs:
        if i.size[0] == 0:
            i.reload()
            _ = i.pixels[0]  # loads it, so its size is known
    for w in want:
        for i in imgs:
            if w in i.name.lower() or w in os.path.basename(i.filepath).lower():
                return i
    return None


def box_blur(a, r):
    for _ in range(3):
        for axis in (0, 1):
            pad = np.pad(a, [(r + 1, r) if i == axis else (0, 0) for i in range(2)], mode='edge')
            c = np.cumsum(pad, axis=axis)
            a = (np.take(c, range(2 * r + 1, c.shape[axis]), axis=axis)
                 - np.take(c, range(0, c.shape[axis] - 2 * r - 1), axis=axis)) / (2 * r + 1)
    return a


def resized(img, size, alpha=False):
    """A copy of `img` at most `size` px (a generated image: the exporter would otherwise write
    the original file from disk)."""
    w, h = img.size
    new = bpy.data.images.new(img.name + '_web', w, h, alpha=alpha)
    new.colorspace_settings.name = img.colorspace_settings.name
    new.pixels[:] = img.pixels[:]
    if max(w, h) > size:
        new.scale(size, max(1, size * h // w))
    return new


def shading(img, size, fine=0.3, clamp=(0.72, 1.12)):
    """A garment texture as grey shading (white = the garment's own colour, as the sim tints
    it): its broad light and dark (blurred luminance relative to the median, clamped, so
    printed emblems and reflective bands go) plus a little of its fine detail."""
    w, h = img.size
    px = np.array(img.pixels[:], dtype=np.float32).reshape(h, w, 4)
    lum = px[..., :3] @ np.array([0.2126, 0.7152, 0.0722], dtype=np.float32)
    a = px[..., 3] > 0.5
    med = float(np.median(lum[a])) if a.any() else float(np.median(lum))
    rel = np.clip(lum / max(med, 1e-3), 0.4, 1.4)
    broad = box_blur(rel, max(2, w // 160))
    detail = np.clip(rel - box_blur(rel, max(1, w // 512)), -0.15, 0.15)
    v = np.clip(np.clip(broad, *clamp) + fine * detail, 0, 1) * 0.9
    px[..., 0] = px[..., 1] = px[..., 2] = v
    px[..., 3] = 1
    new = bpy.data.images.new(img.name + '_grey', w, h, alpha=False)
    new.pixels[:] = px.ravel()
    if max(w, h) > size:
        new.scale(size, size * h // w)
    return new


TEX_OTHER = {'skin': 1024, 'eyes': 256, 'brows': 256, 'lashes': 256}
TEX = {'jacket-puffer': 1024, 'jacket-shell': 1024, 'jacket-hoodie': 512,
       'suit-race': 1024, 'pants-puffer': 1024, 'pants-shell': 512, 'hat-beanie': 512}
done = {}
for o in [o for o in bpy.data.objects if o.type == 'MESH']:
    base = o.name.replace('-lod1', '')
    for slot in o.material_slots:
        m = slot.material
        if not m:
            continue
        if base in done:
            slot.material = done[base]
            continue
        diffuse = image_of(m, 'diffuse', 'tex', 'jacket', 'pant', 'hat', 'skin', '.png')
        normal = image_of(m, 'normal', 'nrm')
        if diffuse is normal:
            diffuse = None
        new = bpy.data.materials.new(base)
        new.use_nodes = True
        nt = new.node_tree
        bsdf = nt.nodes['Principled BSDF']
        bsdf.inputs['Roughness'].default_value = 0.6 if base == 'skin' else 0.8
        if base in GARMENTS and diffuse:
            diffuse = shading(diffuse, TEX[base])
        elif diffuse and base in TEX_OTHER:
            diffuse = resized(diffuse, TEX_OTHER[base], alpha=base in ('brows', 'lashes'))
        if diffuse:
            t = nt.nodes.new('ShaderNodeTexImage')
            t.image = diffuse
            nt.links.new(t.outputs['Color'], bsdf.inputs['Base Color'])
            if base in ('brows', 'lashes'):
                nt.links.new(t.outputs['Alpha'], bsdf.inputs['Alpha'])
        # No normal maps: they were painted for the full meshes, and on the decimated ones
        # they broke the garments into patches. The shading map keeps the quilting.
        if normal and base in GARMENTS and os.environ.get('SKIER_NORMALS'):
            normal = resized(normal, 512)
            t = nt.nodes.new('ShaderNodeTexImage')
            t.image = normal
            t.image.colorspace_settings.name = 'Non-Color'
            nm = nt.nodes.new('ShaderNodeNormalMap')
            nt.links.new(t.outputs['Color'], nm.inputs['Color'])
            nt.links.new(nm.outputs['Normal'], bsdf.inputs['Normal'])
        slot.material = new
        done[base] = new

total = {}
for o in bpy.data.objects:
    if o.type == 'MESH':
        total[o.name] = tris(o)
print('TRIS', json.dumps(total))
bpy.context.scene['skier'] = json.dumps({'body': sex, 'garments': list(GARMENTS), 'fit': fit})

if preview:
    os.makedirs(preview, exist_ok=True)
    scene = bpy.context.scene
    scene.render.engine = 'BLENDER_WORKBENCH'
    scene.display.shading.color_type = 'TEXTURE'
    scene.display.shading.light = 'STUDIO'
    scene.render.resolution_x, scene.render.resolution_y = 600, 900
    cam = bpy.data.objects.new('cam', bpy.data.cameras.new('cam'))
    scene.collection.objects.link(cam)
    scene.camera = cam
    combos = {
        'puffer': ['jacket-puffer', 'pants-puffer', 'hat-beanie'],
        'shell': ['jacket-shell', 'pants-shell'],
        'hoodie': ['jacket-hoodie', 'pants-puffer'],
        'race': ['suit-race'],
        'shell-puffer': ['jacket-shell', 'pants-puffer'],
    }
    for combo, wear in combos.items():
        for o in bpy.data.objects:
            if o.type == 'MESH':
                b = o.name.replace('-lod1', '')
                o.hide_render = o.name.endswith('-lod1') or (b in GARMENTS and b not in wear)
        for view, loc, rot in [('front', (0, -4.2, 0.95), (1.5708, 0, 0)),
                               ('side', (4.2, 0, 0.95), (1.5708, 0, 1.5708)),
                               ('head', (0.35, -0.75, 1.62), (1.5708, 0, 0.44))]:
            cam.location = loc
            cam.rotation_euler = rot
            cam.data.lens = 50 if view != 'head' else 60
            scene.render.filepath = os.path.join(preview, f'{sex}-{combo}-{view}.png')
            bpy.ops.render.render(write_still=True)

bpy.ops.export_scene.gltf(filepath=out, export_format='GLB', export_image_format='WEBP',
                          export_image_quality=80, export_animations=False, export_morph=False,
                          export_yup=True, export_skins=True, export_def_bones=False,
                          export_apply=True, export_extras=True)
print('DONE', out)
