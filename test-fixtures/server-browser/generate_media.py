#!/usr/bin/env python3
"""Generate owned, silent six-second fixture media. No downloads."""
from pathlib import Path
import hashlib
import json
import shutil
import subprocess


def main():
    ffmpeg = shutil.which('ffmpeg')
    if not ffmpeg:
        raise SystemExit('ffmpeg is required only to regenerate the bundled media')
    root = Path(__file__).parent / 'site' / 'media'
    root.mkdir(parents=True, exist_ok=True)
    font = Path('/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf')
    if not font.is_file():
        raise SystemExit('DejaVuSans.ttf missing; specify a locally installed font')
    base = [ffmpeg, '-hide_banner', '-loglevel', 'error', '-nostdin', '-y']
    for color in ('0xd32f2f', '0x16a34a', '0x2563eb'):
        base += ['-f', 'lavfi', '-i', f'color=c={color}:size=320x180:rate=15:duration=2']
    graph = (f"[0:v][1:v][2:v]concat=n=3:v=1:a=0,"
             f"drawtext=fontfile={font}:text='FRAME %{{n}}':"
             "x=12:y=135:fontsize=24:fontcolor=white[v]")
    base += ['-filter_complex_threads', '1', '-filter_complex', graph,
             '-map', '[v]', '-an', '-pix_fmt', 'yuv420p', '-threads', '2']
    formats = {'webm': ['-c:v', 'libvpx', '-deadline', 'good', '-cpu-used', '4',
                        '-b:v', '200k', '-crf', '10'],
               'mp4': ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18',
                       '-movflags', '+faststart']}
    files = []
    for extension, options in formats.items():
        path = root / ('fixture.' + extension)
        subprocess.run(base + options + [str(path)], check=True, timeout=40)
        data = path.read_bytes()
        files.append({'path': str(path.relative_to(root.parent)), 'bytes': len(data),
                      'sha256': hashlib.sha256(data).hexdigest()})
    manifest = {'version': 1, 'ownedSyntheticMedia': True,
        'durationSeconds': 6, 'width': 320, 'height': 180, 'fps': 15, 'audio': False,
        'safeColorProbe': {'x': 24, 'y': 24, 'tolerancePerChannel': 24},
        'phases': [{'time': 0.5, 'name': 'red', 'rgb': [211, 47, 47]},
                   {'time': 2.5, 'name': 'green', 'rgb': [22, 163, 74]},
                   {'time': 4.5, 'name': 'blue', 'rgb': [37, 99, 235]}], 'files': files}
    (root / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')
    print(json.dumps(manifest))


if __name__ == '__main__':
    main()
