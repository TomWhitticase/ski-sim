# EXPERIMENT (#36): rig a static (unrigged) skier mesh, such as mint.gg's CC0 "Skier Character",
# for ?skier=. Headless Blender:
#
#   Blender -b --python mint-rig.py -- in.glb out.glb [sex]
#
# 1. The mesh's skis, poles and boots are cut off (ours are drawn): everything below `BOOT_TOP`
#    of its height, and the pole shafts (thin columns outside the legs, below the hands).
# 2. A MakeHuman (MPFB2) body of the same height in a bulky jacket and trousers gets the Mixamo
#    rig; its arms are swung so its hands land on the model's hands, and that pose becomes the rest
#    pose.
# 3. The skin weights are copied onto the model from the posed MakeHuman body and clothes
#    (nearest face, interpolated), and the MakeHuman meshes are thrown away.
import bpy, sys, os, math
import numpy as np
from mathutils import Vector, Matrix

argv = sys.argv[sys.argv.index('--') + 1:]
src, out = argv[0], argv[1]
sex = argv[2] if len(argv) > 2 else 'male'
BOOT_TOP = float(os.environ.get('BOOT_TOP', 0.115))  # of the height: our boots' cuffs reach here

from bl_ext.user_default.mpfb.services.humanservice import HumanService
from bl_ext.user_default.mpfb.services.exportservice import ExportService

bpy.ops.wm.read_factory_settings(use_empty=True)
female = sex == 'female'
info = HumanService._create_default_human_info_dict()
info['phenotype'].update({'gender': 0.0 if female else 1.0, 'age': 0.45, 'muscle': 0.6,
                          'weight': 0.6, 'height': 0.6, 'proportions': 0.7})
info['rig'] = 'mixamo'
g = 'female' if female else 'male'
info['clothes'] = [f'elvs_emt_uniform_jacket_{g}/elvs_emt_uniform_jacket_{g}.mhclo',
                   f'elvs_emt_uniform_pants_{g}/elvs_emt_uniform_pants_{g}.mhclo']
info['alternative_materials'] = {}
settings = HumanService.get_default_deserialization_settings()
settings['subdiv_levels'] = 0
basemesh = HumanService.deserialize_from_dict(info, settings)
ExportService.bake_modifiers_remove_helpers(basemesh, bake_masks=True, bake_subdiv=False,
                                             remove_helpers=True)
rig = basemesh.parent if basemesh.parent and basemesh.parent.type == 'ARMATURE' else \
    [o for o in bpy.data.objects if o.type == 'ARMATURE'][0]
mh_meshes = [o for o in bpy.data.objects if o.type == 'MESH']

def world_coords(o):
    dg = bpy.context.evaluated_depsgraph_get()
    e = o.evaluated_get(dg)
    m = e.to_mesh()
    co = np.array([tuple(e.matrix_world @ v.co) for v in m.vertices])
    e.to_mesh_clear()
    return co

mh_all = np.concatenate([world_coords(o) for o in mh_meshes])
mh_h = mh_all[:, 2].max() - mh_all[:, 2].min()

# The model, standing on z = 0, as tall as the MakeHuman plus a helmet.
bpy.ops.import_scene.gltf(filepath=src)
model = [o for o in bpy.data.objects if o.type == 'MESH' and o not in mh_meshes][0]
bpy.context.view_layer.objects.active = model
for o in bpy.context.selected_objects: o.select_set(False)
model.select_set(True)
bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
if model.parent:
    model.parent = None
co = np.array([tuple(v.co) for v in model.data.vertices])
lo, hi = co.min(0), co.max(0)
H = hi[2] - lo[2]
s = (mh_h + 0.04) / H
cx, cy = (lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2
model.data.transform(Matrix.Translation((0, 0, 0)) @ Matrix.Scale(s, 4) @
                     Matrix.Translation((-cx, -cy, -lo[2])))
# Facing: MakeHuman faces −y; the model faces the camera at −y too (glTF +z → Blender −y).
co = np.array([tuple(v.co) for v in model.data.vertices])
H = co[:, 2].max()

# Cut off skis, boots and poles.
import bmesh
bm = bmesh.new(); bm.from_mesh(model.data)
bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=0.0005)
bm.verts.ensure_lookup_table()
pts = np.array([tuple(v.co) for v in bm.verts])
# Leg extent: at knee height, the widest |x| of the trousers.
knee = (pts[:, 2] > 0.25 * H) & (pts[:, 2] < 0.32 * H)
ax = np.sort(np.abs(pts[knee, 0]))
gaps = np.nonzero(np.diff(ax) > 0.02 * H)[0]
leg_x = ax[gaps[0]] if len(gaps) else ax[-1]  # the poles stand apart from the legs
# Hands: the lowest points of the arms (outside the hips), between 40 % and 58 % of the height.
arm = (pts[:, 2] > 0.40 * H) & (pts[:, 2] < 0.62 * H) & (np.abs(pts[:, 0]) > leg_x * 1.05)
hands = []
for side in (-1, 1):
    sel = arm & (np.sign(pts[:, 0]) == side)
    p = pts[sel]
    hands.append(p.mean(0) if len(p) else np.array([side * 0.25 * H, 0, 0.5 * H]))
hand_bottom = min(h[2] for h in hands) - 0.06 * H
# Each pole's axis, from its shaft below the hands.
shaft = (pts[:, 2] < hand_bottom) & (pts[:, 2] > BOOT_TOP * H) & (np.abs(pts[:, 0]) > leg_x * 1.08)
axes = {}
for side in (-1, 1):
    p = pts[shaft & (np.sign(pts[:, 0]) == side)]
    if len(p): axes[side] = (np.median(p[:, 0]), np.median(p[:, 1]))
print('pole axes', axes)
POLE_R = 0.022 * H
kill = []
for v, p in zip(bm.verts, pts):
    ax_ = axes.get(1 if p[0] > 0 else -1)
    if ax_ and np.hypot(p[0] - ax_[0], p[1] - ax_[1]) < POLE_R and p[2] < 0.7 * H:
        kill.append(v); continue  # the pole, its grip in the fist and its top
    if p[2] < BOOT_TOP * H:
        kill.append(v)
    elif p[2] < hand_bottom and abs(p[0]) > leg_x * 1.08:
        kill.append(v)  # a pole shaft
    elif p[2] > hand_bottom and abs(p[0]) > leg_x * 0.9 and p[2] < 0.6 * H:
        # the pole's top above the glove: thin, sticking out above the fist
        hx = hands[0 if p[0] < 0 else 1]
        if p[2] > hx[2] + 0.06 * H and np.hypot(p[0] - hx[0], p[1] - hx[1]) < 0.03 * H:
            kill.append(v)
bmesh.ops.delete(bm, geom=kill, context='VERTS')
bm.to_mesh(model.data); bm.free()
print('cut', len(kill), 'hands', hands, 'leg_x', leg_x, 'H', H)

# Pose the MakeHuman's arms onto the model's hands (aim shoulder → hand, a slight elbow bend).
bpy.context.view_layer.objects.active = rig
bpy.ops.object.mode_set(mode='POSE')
pb = rig.pose.bones
def bone(n):
    for k in (f'mixamorig:{n}', n):
        if k in pb: return pb[k]
for side, name in ((1, 'Left'), (-1, 'Right')):
    up = bone(f'{name}Arm'); fore = bone(f'{name}ForeArm'); hand = bone(f'{name}Hand')
    target = Vector(hands[0 if side < 0 else 1])
    if (rig.matrix_world @ up.head).x * side < 0:
        target = Vector(hands[1 if side < 0 else 0])  # the rig's left is +x
    for _ in range(12):  # iterate: rotate the upper arm so the hand heads for the target
        bpy.context.view_layer.update()
        sh = rig.matrix_world @ up.head
        hd = rig.matrix_world @ hand.head
        a = (hd - sh).normalized(); b = (target - sh).normalized()
        q = a.rotation_difference(b)
        # into the bone's local frame
        mw = (rig.matrix_world @ up.matrix).to_quaternion()
        local = mw.inverted() @ q @ mw
        up.rotation_mode = 'QUATERNION'
        up.rotation_quaternion = up.rotation_quaternion @ local
        if q.angle < 1e-3: break
bpy.context.view_layer.update()
bpy.ops.object.mode_set(mode='OBJECT')

# Posed MakeHuman meshes as the weight source (one object).
srcs = []
for o in mh_meshes:
    if 'eye' in o.name.lower() or 'teeth' in o.name.lower() or 'tongue' in o.name.lower():
        continue
    c = o.copy(); c.data = o.data.copy(); bpy.context.collection.objects.link(c)
    for x in bpy.context.selected_objects: x.select_set(False)
    bpy.context.view_layer.objects.active = c; c.select_set(True)
    if c.data.shape_keys:
        bpy.ops.object.shape_key_remove(all=True, apply_mix=True)
    for m in list(c.modifiers):
        bpy.ops.object.modifier_apply(modifier=m.name)
    c.parent = None
    srcs.append(c)
for x in bpy.context.selected_objects: x.select_set(False)
for c in srcs: c.select_set(True)
bpy.context.view_layer.objects.active = srcs[0]
bpy.ops.object.join()
source = srcs[0]
# Only the bones' groups.
for vg in list(source.vertex_groups):
    if not vg.name.startswith('mixamorig'):
        source.vertex_groups.remove(vg)

# Copy the weights.
for vg in source.vertex_groups:
    model.vertex_groups.new(name=vg.name)
for x in bpy.context.selected_objects: x.select_set(False)
model.select_set(True); source.select_set(True)
bpy.context.view_layer.objects.active = source
dt = model.modifiers.new('dt', 'DATA_TRANSFER')
dt.object = source
dt.use_vert_data = True
dt.data_types_verts = {'VGROUP_WEIGHTS'}
dt.vert_mapping = 'POLYINTERP_NEAREST'
dt.layers_vgroup_select_src = 'ALL'
dt.layers_vgroup_select_dst = 'NAME'
for x in bpy.context.selected_objects: x.select_set(False)
bpy.context.view_layer.objects.active = model; model.select_set(True)
bpy.ops.object.modifier_apply(modifier='dt')
# Limit to 4 influences and normalise.
bpy.ops.object.vertex_group_limit_total(group_select_mode='ALL', limit=4)
bpy.ops.object.vertex_group_normalize_all(lock_active=False)

# The pose becomes the rest pose; the model is skinned to it.
for o in list(bpy.data.objects):
    if o.type == 'MESH' and o is not model:
        bpy.data.objects.remove(o)
for x in bpy.context.selected_objects: x.select_set(False)
bpy.context.view_layer.objects.active = rig; rig.select_set(True)
bpy.ops.object.mode_set(mode='POSE')
bpy.ops.pose.armature_apply(selected=False)
bpy.ops.object.mode_set(mode='OBJECT')
model.parent = rig
model.matrix_parent_inverse = rig.matrix_world.inverted()
mod = model.modifiers.new('rig', 'ARMATURE'); mod.object = rig

# Textures at most 1024 px.
for img in bpy.data.images:
    w, h = img.size
    if max(w, h) > 1024:
        f = 1024 / max(w, h); img.scale(int(w * f), int(h * f))
tris = sum(len(p.vertices) - 2 for p in model.data.polygons)
print('TRIS', tris)
bpy.ops.export_scene.gltf(filepath=out, export_format='GLB', export_image_format='WEBP',
    export_image_quality=85, export_animations=False, export_morph=False, export_yup=True,
    export_skins=True, export_def_bones=False, export_apply=False)
print('DONE', out)
