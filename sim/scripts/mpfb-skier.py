# EXPERIMENT (#36): build a MakeHuman (MPFB2) skier in Blender, headless, and export a web GLB
# for ?skier=. Everything it uses is CC0 (the MakeHuman base mesh, system skins, eyes, eyebrows)
# or CC-BY (the community clothes named below: credit their authors).
#
#   Blender -b --python mpfb-skier.py -- out.glb [male|female] [outfit]
#
# Needs the MPFB extension and the "makehuman system assets" pack (plus the clothes' packs,
# suits03 for the EMT jacket and pants) installed in MPFB's user data directory.
import bpy, sys, os
import numpy as np

argv = sys.argv[sys.argv.index('--') + 1:]
out = argv[0]
sex = argv[1] if len(argv) > 1 else 'male'
outfit = argv[2] if len(argv) > 2 else 'emt'

from bl_ext.user_default.mpfb.services.humanservice import HumanService
from bl_ext.user_default.mpfb.services.exportservice import ExportService
from bl_ext.user_default.mpfb.services.locationservice import LocationService

bpy.ops.wm.read_factory_settings(use_empty=True)
female = sex == 'female'
OUTFITS = {
    # Jacket + pants: a bulky rescue-team shell jacket and cargo-pocketed trousers (CC-BY
    # Elvaerwyn), stripped of their crosses and reflective bands and dyed (jacket recolourable).
    'emt': [f"elvs_emt_uniform_jacket_{'female' if female else 'male'}",
            f"elvs_emt_uniform_pants_{'female' if female else 'male'}"],
    # A quilted puffer jacket and padded ski trousers (CC-BY Elvaerwyn, made for the female
    # body; MakeHuman refits them to any).
    'puffer': ['elvs_puffer_jacket_2', 'Elvs_winter_puffpant_l2'],
    # A one-piece race suit (CC-BY Elvaerwyn), as a ski race suit / onesie.
    'race': [f"elvs_racing_fire_suit_{'female' if female else 'male'}1"],
}
info = HumanService._create_default_human_info_dict()
info['phenotype'].update({
    'gender': 0.0 if female else 1.0, 'age': 0.45, 'muscle': 0.6, 'weight': 0.5,
    'height': 0.62 if not female else 0.55, 'proportions': 0.7,
    'race': {'caucasian': 0.9, 'asian': 0.05, 'african': 0.05},
})
info['rig'] = 'mixamo'
info['eyes'] = 'low-poly/low-poly.mhclo'
info['eyebrows'] = 'eyebrow001/eyebrow001.mhclo' if not female else 'eyebrow010/eyebrow010.mhclo'
info['eyelashes'] = 'eyelashes01/eyelashes01.mhclo'
info['clothes'] = [f'{c}/{c}.mhclo' for c in OUTFITS[outfit]]
info['skin_mhmat'] = ('young_caucasian_female/young_caucasian_female.mhmat' if female
                      else 'young_caucasian_male/young_caucasian_male.mhmat')
info['skin_material_type'] = 'MAKESKIN'
info['eyes_material_type'] = 'MAKESKIN'
info['alternative_materials'] = {}
settings = HumanService.get_default_deserialization_settings()
settings['subdiv_levels'] = 0
basemesh = HumanService.deserialize_from_dict(info, settings)

# Bake the clothes' delete groups (mask modifiers) and drop the helper geometry.
ExportService.bake_modifiers_remove_helpers(basemesh, bake_masks=True, bake_subdiv=False,
                                             remove_helpers=True)

def image_of(mat, *want):
    if not mat or not mat.node_tree: return None
    imgs = [n.image for n in mat.node_tree.nodes if n.type == 'TEX_IMAGE' and n.image]
    for w in want:
        for i in imgs:
            if w in i.name.lower() or w in os.path.basename(i.filepath).lower(): return i
    return imgs[0] if imgs and not want else None

def box_blur(a, r):
    """Separable box blur of a 2-D array (radius r px), three passes ~ a Gaussian."""
    for _ in range(3):
        for axis in (0, 1):
            pad = np.pad(a, [(r + 1, r) if i == axis else (0, 0) for i in range(2)], mode='edge')
            c = np.cumsum(pad, axis=axis)
            a = (np.take(c, range(2 * r + 1, c.shape[axis]), axis=axis)
                 - np.take(c, range(0, c.shape[axis] - 2 * r - 1), axis=axis)) / (2 * r + 1)
    return a

def dye(img, ref, fine=0.25, clamp=(0.75, 1.1)):
    """Repaint a clothes texture as one colour with its shading kept: the texture's broad
    shading (blurred luminance, clamped, so printed emblems and reflective bands vanish) plus a
    little of its fine detail, times the dye colour."""
    w, h = img.size
    px = np.array(img.pixels[:], dtype=np.float32).reshape(h, w, 4)
    lum = px[..., :3] @ np.array([0.2126, 0.7152, 0.0722], dtype=np.float32)
    a = px[..., 3] > 0.5
    med = float(np.median(lum[a])) if a.any() else float(np.median(lum))
    rel = np.clip(lum / max(med, 1e-3), 0.4, 1.3)
    broad = box_blur(rel, max(2, w // 128))
    detail = np.clip(rel - box_blur(rel, max(1, w // 512)), -0.15, 0.15)
    out = np.clip(broad, *clamp) + fine * detail
    ref = np.array(ref, dtype=np.float32)
    px[..., :3] = np.clip(out[..., None] * ref[None, None, :], 0, 1)
    new = bpy.data.images.new(img.name + '_dyed', w, h, alpha=True)
    new.pixels[:] = px.ravel()
    return new

def srgb(hexv):
    c = [((hexv >> s) & 255) / 255 for s in (16, 8, 0)]
    return c  # image pixels are sRGB-encoded for colour textures

# Simple glTF-friendly materials: base colour (+ normal) per object.
JACKET = 0xb0262b  # a red shell, recoloured per player in the sim
PANTS = 0x23262b
for o in [o for o in bpy.data.objects if o.type == 'MESH']:
    name = o.name.lower()
    part = name.split('.', 1)[1] if '.' in name else 'skin'
    for slot in o.material_slots:
        m = slot.material
        if not m: continue
        diffuse = image_of(m, 'diffuse', 'tex', '.png')
        normal = image_of(m, 'normal')
        if diffuse is normal: diffuse = None
        if 'jacket' in name or 'race_suit' in name or 'racing' in name:
            if diffuse: diffuse = dye(diffuse, srgb(JACKET))
            role = 'jacket'
        elif 'pants' in name or 'pant' in name:
            if diffuse: diffuse = dye(diffuse, srgb(PANTS))
            role = 'pants'
        else:
            role = part
        new = bpy.data.materials.new(f'{role}')
        new.use_nodes = True
        nt = new.node_tree
        bsdf = nt.nodes['Principled BSDF']
        bsdf.inputs['Roughness'].default_value = 0.55 if role == 'jacket' else 0.75
        if diffuse:
            t = nt.nodes.new('ShaderNodeTexImage'); t.image = diffuse
            nt.links.new(t.outputs['Color'], bsdf.inputs['Base Color'])
            if 'eyebrow' in name or 'eyelash' in name:
                nt.links.new(t.outputs['Alpha'], bsdf.inputs['Alpha'])
                new.blend_method = 'BLEND' if hasattr(new, 'blend_method') else None
        if normal:
            t = nt.nodes.new('ShaderNodeTexImage'); t.image = normal
            t.image.colorspace_settings.name = 'Non-Color'
            nm = nt.nodes.new('ShaderNodeNormalMap')
            nt.links.new(t.outputs['Color'], nm.inputs['Color'])
            nt.links.new(nm.outputs['Normal'], bsdf.inputs['Normal'])
        slot.material = new
    # Drop shape keys, keeping the shaped body (the exporter would bake every target otherwise).
    if o.data.shape_keys:
        for x in bpy.context.selected_objects: x.select_set(False)
        bpy.context.view_layer.objects.active = o
        o.select_set(True)
        bpy.ops.object.shape_key_remove(all=True, apply_mix=True)
import bmesh
import re as _re
def dominant_delete(o, pattern):
    """Delete vertices whose strongest bone matches `pattern` (hands and feet: ours are drawn)."""
    names = {g.index: g.name for g in o.vertex_groups}
    rx = _re.compile(pattern, _re.I)
    kill = set()
    for v in o.data.vertices:
        gs = [(g.group, g.weight) for g in v.groups if g.weight > 0 and names.get(g.group, '').startswith('mixamorig')]
        if not gs: continue
        gi = max(gs, key=lambda kv: kv[1])[0]
        if rx.search(names.get(gi, '')): kill.add(v.index)
    bm = bmesh.new(); bm.from_mesh(o.data); bm.verts.ensure_lookup_table()
    bmesh.ops.delete(bm, geom=[bm.verts[i] for i in kill], context='VERTS')
    bm.to_mesh(o.data); bm.free()
    print('groups', len(names), 'verts', len(o.data.vertices))
    return len(kill)

DECIMATE = {'skin': float(os.environ.get('DEC_BODY', 0.45)), 'jacket': float(os.environ.get('DEC_JACKET', 0.6)),
            'pants': float(os.environ.get('DEC_PANTS', 0.6))}
for o in [o for o in bpy.data.objects if o.type == 'MESH']:
    role = o.material_slots[0].material.name if o.material_slots and o.material_slots[0].material else ''
    if role == 'skin':
        n = dominant_delete(o, r'(hand|thumb|index|middle|ring|pinky|foot|toe)')
        print('deleted hand/foot verts', n)
    r = DECIMATE.get(role)
    if r and r < 1:
        for x in bpy.context.selected_objects: x.select_set(False)
        bpy.context.view_layer.objects.active = o; o.select_set(True)
        mod = o.modifiers.new('dec', 'DECIMATE'); mod.ratio = r
        # Decimate before the armature modifier, then apply it.
        while o.modifiers[0].name != 'dec': bpy.ops.object.modifier_move_up(modifier='dec')
        bpy.ops.object.modifier_apply(modifier='dec')

# Tongue and teeth aren't seen.
for o in list(bpy.data.objects):
    if o.type == 'MESH' and any(k in o.name.lower() for k in ('teeth', 'tongue')):
        bpy.data.objects.remove(o)
# Images: at most 1024 px (2048 for the skin's face detail isn't worth the download here).
for img in bpy.data.images:
    w, h = img.size
    if max(w, h) > 1024:
        f = 1024 / max(w, h); img.scale(int(w * f), int(h * f))
tris = 0
for o in bpy.data.objects:
    if o.type == 'MESH':
        n = sum(len(p.vertices) - 2 for p in o.data.polygons)
        tris += n
        print('MESH', o.name, n, [s.material.name for s in o.material_slots if s.material])
print('TRIS', tris)
bpy.ops.export_scene.gltf(filepath=out, export_format='GLB', export_image_format='WEBP',
    export_image_quality=82, export_animations=False, export_morph=False, export_yup=True,
    export_skins=True, export_def_bones=False, export_apply=True)
print('DONE', out)
