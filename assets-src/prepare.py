# Готовит картинки сайта из assets-src в public/img. Запуск: python assets-src/prepare.py
from PIL import Image, ImageDraw
from pathlib import Path
src = Path(__file__).parent
out = src.parent / 'public' / 'img'
names = {'p2':'french-toast','p3':'crispy','p4':'bbq','p7':'sandwich','p8':'kitchen','p9':'bread','p10':'tartare',
         'p14':'tacos','p15':'cooks','p17':'service','p19':'chef','p22':'sliders','p25':'graffiti'}
for k, n in names.items():
    im = Image.open(src / f'{k}.jpg').convert('RGB')
    im.thumbnail((1100, 1500), Image.LANCZOS)
    im.save(out / f'{n}.webp', quality=80, method=6)

# логотип: убираем белый фон, мех на шапке остаётся белым
av = Image.open(src / 'avatar.jpg').convert('RGB')
W, H = av.size
m = av.copy()
ImageDraw.floodfill(m, (0, 0), (255, 0, 255), thresh=28)
a = av.convert('RGBA'); px = a.load(); mp = m.load(); ap = av.load()
for y in range(H):
    for x in range(W):
        r, g, b = ap[x, y]
        if mp[x, y] == (255, 0, 255):
            px[x, y] = (r, g, b, 0)
        elif x > 400 and min(r, g, b) > 150 and max(r, g, b) - min(r, g, b) < 30:   # просветы внутри букв
            px[x, y] = (r, g, b, 0 if min(r, g, b) > 225 else int((225 - min(r, g, b)) / 75 * 255))
a = a.crop(a.getbbox())
a.thumbnail((640, 640), Image.LANCZOS)
a.save(out / 'logo.png')
light = a.copy(); px = light.load()
for y in range(light.height):
    for x in range(light.width):
        r, g, b, al = px[x, y]
        if max(r, g, b) < 90: px[x, y] = (255, 255, 255, al)
light.save(out / 'logo-light.png')
fav = Image.new('RGBA', (180, 180), (255, 90, 20, 255))
t = a.copy(); t.thumbnail((164, 164), Image.LANCZOS); fav.alpha_composite(t, ((180 - t.width) // 2, (180 - t.height) // 2))
fav.save(out / 'icon.png')

# круглая наклейка с чека
s = Image.open(src / 'p18.jpg').convert('RGB')
W, H = s.size
hsv = s.convert('HSV').load()
xs, ys = [], []
for y in range(int(H*.35), int(H*.7), 2):
    for x in range(int(W*.3), int(W*.7), 2):
        h, sat, v = hsv[x, y]
        if (h < 18 or h > 245) and sat > 150 and v > 110: xs.append(x); ys.append(y)
box = (min(xs), min(ys), max(xs), max(ys))
st = s.crop(box).resize((420, 420), Image.LANCZOS).convert('RGBA')
mask = Image.new('L', (1680, 1680), 0); ImageDraw.Draw(mask).ellipse((10, 10, 1670, 1670), fill=255)
st.putalpha(mask.resize((420, 420), Image.LANCZOS))
st.save(out / 'sticker.webp', quality=88)
print('sticker box', box)
