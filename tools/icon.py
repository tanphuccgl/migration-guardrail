from pathlib import Path
from PIL import Image, ImageDraw
r=Path(__file__).resolve().parents[1];(r/'assets').mkdir(exist_ok=True)
im=Image.new('RGBA',(256,256),(19,30,48,255));d=ImageDraw.Draw(im)
d.rounded_rectangle((29,27,227,229),radius=38,fill=(28,47,70),outline=(92,225,179),width=10)
d.ellipse((66,55,190,99),fill=(51,77,103),outline=(199,245,229),width=7)
d.rectangle((66,77,190,178),fill=(51,77,103));d.ellipse((66,151,190,195),fill=(51,77,103),outline=(199,245,229),width=7)
for y in (84,119,156):d.arc((66,y-22,190,y+22),0,180,fill=(199,245,229),width=5)
d.polygon([(151,119),(205,119),(178,171)],fill=(245,182,66),outline=(255,227,158))
d.line((178,133,178,151),fill=(49,39,21),width=6);d.ellipse((175,157,181,163),fill=(49,39,21))
im.save(r/'assets/icon.png',optimize=True)
