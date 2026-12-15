"""Rasterize the cell grids from demo.mjs; only the header is outside the TUI."""
import json
import subprocess
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont


def font(style):
    spec = f'Sarasa Term SC:style={style}'
    path, idx = subprocess.check_output(
        ['fc-match', '-f', '%{file}\n%{index}', spec], text=True).splitlines()
    face = ImageFont.truetype(path, 20, index=int(idx))
    if face.getname()[0] != 'Sarasa Term SC':
        raise SystemExit('Sarasa Term SC required for Chinese and box drawing glyphs')
    return face


regular, bold = font('Regular'), font('Bold')
cw, ch, pad, header = 10, 26, 18, 54


def rgb(n):
    return (n >> 16, n >> 8 & 255, n & 255)


def paint(frame):
    grid = frame['cells']
    width = len(grid[0]) * cw + 2 * pad
    height = len(grid) * ch + 2 * pad + header
    image = Image.new('RGB', (width, height), '#1e1e2e')
    draw = ImageDraw.Draw(image)
    draw.rectangle((0, 0, width, header - 1), '#11111b')
    draw.text((pad, 34), 'dsh-neotui', font=bold, fill='#89b4fa', anchor='ls')
    draw.text((pad + 120, 34), '模拟会话', font=regular, fill='#9399b2', anchor='ls')
    right = width - pad
    if frame['keys']:
        left = right - bold.getlength(frame['keys']) - 24
        draw.rounded_rectangle((left, 10, right, 44), 6, fill='#313244')
        draw.text((left + 12, 34), frame['keys'], font=bold, fill='#a6e3a1', anchor='ls')
        right = left - 14
    draw.text((right, 34), frame['scene'], font=bold, fill='#cdd6f4', anchor='rs')
    for row, cells in enumerate(grid):
        y = header + pad + row * ch
        for col, (char, fg, bg, style, wide) in enumerate(cells):
            if not char:  # wide continuation
                continue
            x = pad + col * cw
            end = x + cw * (2 if wide else 1) - 1
            if style & 16:
                fg, bg = bg, fg
            draw.rectangle((x, y, end, y + ch - 1), fill=rgb(bg))
            if char != ' ':
                face = bold if style & 1 else regular
                draw.text((x, y + 20), char, font=face, fill=rgb(fg), anchor='ls')
            if style & 8:
                draw.line((x, y + 22, end, y + 22), fill=rgb(fg))
    if cursor := frame.get('cursor'):
        x = pad + cursor['x'] * cw
        y = header + pad + cursor['y'] * ch
        draw.line((x, y + 2, x, y + ch - 2), fill='#f5e0dc', width=2)
    return image


if __name__ == '__main__':
    frames = json.load(sys.stdin)
    images = [paint(frame) for frame in frames]
    # Shared palette and no dithering keep stationary text pixel-identical.
    sample = Image.new('RGB', (images[0].width, images[0].height * len(images)))
    for i, im in enumerate(images):
        sample.paste(im, (0, i * im.height))
    palette = sample.quantize(colors=255)
    images = [im.quantize(palette=palette, dither=Image.Dither.NONE) for im in images]
    output = Path(sys.argv[1])
    images[0].save(output, save_all=True, append_images=images[1:], loop=0,
                   duration=[frame['ms'] for frame in frames], disposal=1)
    print(f'{output}: {len(images)} frames, {output.stat().st_size:,} bytes')
