from pathlib import Path
import base64
encoded = 'data:image/webp;base64,' + base64.b64encode(Path('assets/concert.webp').read_bytes()).decode('ascii')
html = Path("work/aftershow.html").read_text(encoding="utf-8-sig")
js = Path("work/aftershow.js").read_text(encoding="utf-8-sig")
js = js.replace('__EXAMPLE_LINK_1__', 'https://www.youtube.com/watch?v=0ZUo_HhB564')
js = js.replace('__EXAMPLE_LINK_2__', 'https://music.douyin.com/qishui/song/7168836324076718113')
html = html.replace("url('__HERO__')", "var(--concert-photo)")
html = html.replace(":root{", ":root{--concert-photo:url('" + encoded + "');", 1)
html = html.replace("__APP__", js)
Path("outputs/散场以后.html").write_text(html, encoding="utf-8")
print(f"Built {len(html.encode('utf-8')):,} bytes")
