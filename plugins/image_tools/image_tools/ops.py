"""Image work with Pillow: open a picture upright, change it, and write it in any of the formats.

A :class:`Picture` holds the frames (one, or every frame of an animation) already turned the way the camera
was held, plus what should travel with them: EXIF without its orientation, the colour profile, XMP and DPI.
Frames are kept in L, LA, RGB, RGBA or CMYK; :func:`encode` converts them for each format (flattening
transparency onto a background for JPEG and BMP, CMYK to RGB through its colour profile, padding icons
to a square) and returns the bytes, so a job can compare sizes before anything is written.
"""

from __future__ import annotations

import io
import math
import re
from dataclasses import dataclass, field, replace
from typing import Dict, List, Optional, Sequence, Tuple, Union

from PIL import Image, ImageChops, ImageColor, ImageOps, ImageSequence

# The user's own photos: panoramas, scans and drone shots go past Pillow's decompression-bomb guard.
Image.MAX_IMAGE_PIXELS = None


def _register_heif() -> bool:
    """HEIC opens only if a HEIF plugin for Pillow is installed (none ships: their wheels carry LGPL/GPL codecs)."""
    for name in ("pillow_heif", "pi_heif"):
        try:
            __import__(name).register_heif_opener()
            return True
        except Exception:
            continue
    return False


HEIF = _register_heif()


@dataclass(frozen=True)
class Format:
    key: str
    pil: str
    ext: str
    alpha: bool
    animation: bool
    lossy: bool
    label: str


FORMATS: Dict[str, Format] = {f.key: f for f in (
    Format("jpeg", "JPEG", ".jpg", False, False, True, "JPEG"),
    Format("png", "PNG", ".png", True, True, False, "PNG"),
    Format("webp", "WEBP", ".webp", True, True, True, "WebP"),
    Format("avif", "AVIF", ".avif", True, True, True, "AVIF"),
    Format("gif", "GIF", ".gif", True, True, False, "GIF"),
    Format("bmp", "BMP", ".bmp", False, False, False, "BMP"),
    Format("tiff", "TIFF", ".tiff", True, False, False, "TIFF"),
    Format("ico", "ICO", ".ico", True, False, False, "ICO"),
)}
ALIASES = {"jpg": "jpeg", "jpe": "jpeg", "jfif": "jpeg", "tif": "tiff", "apng": "png", "dib": "bmp", "icon": "ico"}
#: Pillow's format names for the formats this plugin writes (an iPhone or Pixel JPEG often opens as MPO).
FROM_PIL = {"JPEG": "jpeg", "MPO": "jpeg", "PNG": "png", "WEBP": "webp", "AVIF": "avif", "GIF": "gif",
            "BMP": "bmp", "DIB": "bmp", "TIFF": "tiff", "ICO": "ico"}
ANIMATED_PIL = {"GIF", "WEBP", "PNG", "AVIF"}
EXIF_FORMATS = {"jpeg", "png", "webp", "avif", "tiff"}
ICC_FORMATS = {"jpeg", "png", "webp", "avif", "tiff"}
ICON_SIZES = (16, 24, 32, 48, 64, 128, 256)
RGB = Tuple[int, int, int]

_TRANSPOSE = {
    2: Image.Transpose.FLIP_LEFT_RIGHT, 3: Image.Transpose.ROTATE_180, 4: Image.Transpose.FLIP_TOP_BOTTOM,
    5: Image.Transpose.TRANSPOSE, 6: Image.Transpose.ROTATE_270, 7: Image.Transpose.TRANSVERSE,
    8: Image.Transpose.ROTATE_90,
}
LANCZOS = Image.Resampling.LANCZOS


def format_key(name: str) -> str:
    key = str(name or "").strip().lower().lstrip(".")
    key = ALIASES.get(key, key)
    if key not in FORMATS:
        raise ValueError(f'Unknown format "{name}". Use png, jpeg, webp, avif, gif, bmp, tiff or ico.')
    return key


def parse_color(text: str, default: RGB = (255, 255, 255)) -> Optional[RGB]:
    """A colour name or #hex as RGB; ``None`` for "transparent"."""
    value = str(text or "").strip().lower()
    if not value:
        return default
    if value in ("transparent", "none", "clear"):
        return None
    try:
        return ImageColor.getrgb(value)[:3]
    except ValueError:
        raise ValueError(f'Unknown colour "{text}". Use a name like "white" or a code like "#1e293b".') from None


@dataclass
class Picture:
    frames: List[Image.Image]
    durations: List[int]
    loop: Optional[int]
    #: The source's format as a key of FORMATS, or None when Pillow can read it but not write it (HEIC, PSD…).
    source: Optional[str]
    pil_format: str
    #: Upright size before any shrink-on-load.
    original_size: Tuple[int, int]
    exif: Optional[bytes] = None
    icc: Optional[bytes] = None
    xmp: Optional[bytes] = None
    dpi: Optional[Tuple[float, float]] = None
    #: The source JPEG's quantization tables and subsampling, to save edits at the quality it had.
    jpeg_tables: Dict = field(default_factory=dict)
    orientation: int = 1
    notes: List[str] = field(default_factory=list)

    @property
    def animated(self) -> bool:
        return len(self.frames) > 1

    @property
    def size(self) -> Tuple[int, int]:
        return self.frames[0].size

    @property
    def transparent(self) -> bool:
        return any(has_transparency(f) for f in self.frames[:1])

    def with_frames(self, frames: List[Image.Image]) -> "Picture":
        return replace(self, frames=frames, notes=list(self.notes))


def has_transparency(img: Image.Image) -> bool:
    return img.mode in ("RGBA", "LA") and img.getchannel("A").getextrema()[0] < 255


def _int(value, default: int) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def _bytes(value) -> Optional[bytes]:
    if not value:
        return None
    return value.encode("utf-8") if isinstance(value, str) else bytes(value)


def normal(img: Image.Image) -> Image.Image:
    """The image in L, LA, RGB, RGBA or CMYK, the modes every step below works with."""
    mode = img.mode
    if mode in ("RGB", "L") and "transparency" in img.info:
        return img.convert("RGBA" if mode == "RGB" else "LA")
    if mode in ("RGB", "RGBA", "L", "LA", "CMYK"):
        return img
    if mode in ("P", "PA"):
        return img.convert("RGBA" if mode == "PA" or img.has_transparency_data else "RGB")
    if mode == "1":
        return img.convert("L")
    if mode.startswith("I") or mode == "F":
        wide = img.convert("I") if mode != "I" else img
        high = wide.getextrema()[1] or 0
        scale = 255 / 65535 if high > 255 else 1.0
        return wide.point(lambda v: v * scale).convert("L")
    if mode in ("RGBa", "La"):
        return img.convert("RGBA" if mode == "RGBa" else "LA")
    return img.convert("RGBA" if "A" in mode else "RGB")


def load(path, *, shrink_to: Optional[Tuple[int, int]] = None, first_frame_only: bool = False) -> Picture:
    """Open ``path`` upright. ``shrink_to`` (upright width, height) lets a big JPEG decode at a smaller scale
    that is still at least twice that size, which makes thumbnails of 50-megapixel photos fast."""
    with Image.open(path) as im:
        pil_format = im.format or ""
        try:
            exif = im.getexif()
        except Exception:
            exif = Image.Exif()
        orientation = _int(exif.get(0x0112), 1)
        if orientation not in _TRANSPOSE:
            orientation = 1
        turned = orientation in (5, 6, 7, 8)
        w, h = im.size
        original = (h, w) if turned else (w, h)
        count = _int(getattr(im, "n_frames", 1), 1)
        animated = pil_format in ANIMATED_PIL and count > 1 and not first_frame_only
        notes: List[str] = []
        tables: Dict = {}
        if pil_format in ("JPEG", "MPO"):
            try:
                from PIL import JpegImagePlugin

                tables = {"qtables": im.quantization}
                sampling = JpegImagePlugin.get_sampling(im)
                if sampling != -1:
                    tables["subsampling"] = sampling
            except Exception:
                tables = {}
            if shrink_to:
                sw, sh = (shrink_to[1], shrink_to[0]) if turned else shrink_to
                try:
                    im.draft(im.mode, (max(1, int(sw * 2)), max(1, int(sh * 2))))
                except Exception:
                    pass
        if animated:
            info = dict(im.info)
            frames, durations = [], []
            for frame in ImageSequence.Iterator(im):
                durations.append(_int(frame.info.get("duration") or info.get("duration"), 100) or 100)
                frames.append(frame.convert("RGBA"))
            if orientation != 1:
                frames = [f.transpose(_TRANSPOSE[orientation]) for f in frames]
                del exif[0x0112]
                info["exif"] = exif.tobytes()
        else:
            if count > 1 and pil_format == "TIFF":
                notes.append("used the first page only")
            upright = ImageOps.exif_transpose(im)
            info = dict(upright.info)
            frames, durations = [normal(upright)], [0]
        return Picture(
            frames=frames, durations=durations, loop=info.get("loop"), source=FROM_PIL.get(pil_format),
            pil_format=pil_format, original_size=original, exif=_bytes(info.get("exif")),
            icc=_bytes(info.get("icc_profile")), xmp=_bytes(info.get("xmp") or info.get("XML:com.adobe.xmp")),
            dpi=info.get("dpi"), jpeg_tables=tables, orientation=orientation, notes=notes,
        )


def output_key(pic: Picture, wanted: str = "keep") -> str:
    """The format to write: the one asked for, else the source's own; a source Pillow can't write (HEIC, PSD…)
    becomes JPEG, or PNG when it has transparency."""
    if wanted and wanted != "keep":
        return format_key(wanted)
    if pic.source:
        return pic.source
    return "png" if pic.transparent else "jpeg"


def extension(key: str, original_suffix: str = "") -> str:
    """The new file's extension: the original's own spelling (.JPG, .jpeg) when the format didn't change."""
    if original_suffix and ALIASES.get(original_suffix.lower().lstrip("."), original_suffix.lower().lstrip(".")) == key:
        return original_suffix
    return FORMATS[key].ext


# ----------------------------------------------------------------------- encoding


def _cmyk_to_rgb(img: Image.Image, icc: Optional[bytes]) -> Image.Image:
    if icc:
        try:
            from PIL import ImageCms

            src = ImageCms.ImageCmsProfile(io.BytesIO(icc))
            return ImageCms.profileToProfile(img, src, ImageCms.createProfile("sRGB"), outputMode="RGB")
        except Exception:
            pass
    return img.convert("RGB")


def flatten(img: Image.Image, background: RGB) -> Image.Image:
    rgba = img.convert("RGBA")
    base = Image.new("RGB", img.size, background)
    base.paste(rgba, mask=rgba.getchannel("A"))
    return base


def _icon_base(img: Image.Image, side: int) -> Image.Image:
    """A square RGBA image at least ``side`` pixels, the original centred on transparency."""
    img = img.convert("RGBA")
    w, h = img.size
    square = max(w, h)
    if w != h:
        canvas = Image.new("RGBA", (square, square), (0, 0, 0, 0))
        canvas.paste(img, ((square - w) // 2, (square - h) // 2))
        img = canvas
    if square < side:
        img = img.resize((side, side), LANCZOS)
    return img


def _prepare(img: Image.Image, key: str, background: RGB) -> Tuple[Image.Image, bool]:
    """The frame in a mode ``key`` can store; True when real transparency was filled in."""
    if key in ("jpeg", "bmp"):
        if img.mode == "CMYK" and key == "jpeg":
            return img, False
        if img.mode in ("RGBA", "LA"):
            return flatten(img, background), has_transparency(img)
        return (img if img.mode in ("RGB", "L") else img.convert("RGB")), False
    if key in ("webp", "avif", "gif"):
        if img.mode == "L" and key != "gif":
            return img.convert("RGB"), False
        if img.mode == "LA":
            return img.convert("RGBA"), False
        if img.mode == "CMYK":
            return img.convert("RGB"), False
        return img, False
    if key == "ico":
        return img.convert("RGBA"), False
    if key == "png" and img.mode == "CMYK":
        return img.convert("RGB"), False
    return img, False


def encode(pic: Picture, key: str, *, quality: Optional[int] = None, default_quality: int = 90,
           lossless: bool = False, background: RGB = (255, 255, 255), keep_metadata: bool = True,
           icon_sizes: Sequence[int] = ICON_SIZES, png_colors: int = 0, small: bool = False) -> Tuple[bytes, List[str]]:
    """``pic`` as a file of format ``key``, and notes on what changed on the way (frames dropped, transparency
    filled). ``quality`` None keeps a JPEG source's own quality when the result is JPEG too; ``small`` spends
    more time to make PNG and WebP files smaller."""
    fmt = FORMATS[key]
    notes: List[str] = []
    frames = pic.frames if (pic.animated and fmt.animation) else pic.frames[:1]
    if pic.animated and not fmt.animation:
        notes.append(f"{fmt.label} can't be animated, so only the first frame was kept")
    icc = pic.icc
    if frames[0].mode == "CMYK" and not (key in ("jpeg", "tiff") and key == pic.source):
        frames = [_cmyk_to_rgb(f, icc) for f in frames]
        icc = None
    prepared: List[Image.Image] = []
    filled = False
    for f in frames:
        g, flat = _prepare(f, key, background)
        filled = filled or flat
        g.info = {}  # what travels with the file is passed explicitly below, and only that
        prepared.append(g)
    if filled:
        notes.append("transparent areas were filled with the background colour")

    params: Dict = {}
    if icc and key in ICC_FORMATS:
        params["icc_profile"] = icc
    if keep_metadata:
        if pic.exif and key in EXIF_FORMATS:
            params["exif"] = pic.exif
        if pic.xmp and key in ("jpeg", "webp", "avif"):
            params["xmp"] = pic.xmp
        if pic.dpi and key in ("jpeg", "png", "tiff", "bmp"):
            try:
                params["dpi"] = (float(pic.dpi[0]), float(pic.dpi[1]))
            except (TypeError, ValueError, IndexError):
                pass
    q = max(1, min(100, int(quality or default_quality or 90)))
    tables = False
    if key == "jpeg":
        if quality is None and pic.jpeg_tables and pic.source == "jpeg":
            params.update(pic.jpeg_tables)
            tables = True
        else:
            params["quality"] = q
        params.update(optimize=True, progressive=True)
    elif key == "png":
        if small:
            params.update(optimize=True, compress_level=9)
        if png_colors:
            colors = max(2, min(256, int(png_colors)))
            prepared = [g.quantize(colors=colors, method=Image.Quantize.FASTOCTREE if g.mode == "RGBA" else Image.Quantize.MEDIANCUT,
                                   dither=Image.Dither.FLOYDSTEINBERG) if g.mode in ("RGB", "RGBA") else g for g in prepared]
    elif key == "webp":
        params.update(quality=q, method=6 if small else 4)
        if lossless:
            params["lossless"] = True
    elif key == "avif":
        params["quality"] = 100 if lossless else q
    elif key == "gif":
        params["optimize"] = True
    elif key == "tiff":
        params["compression"] = "tiff_lzw"
    elif key == "ico":
        sizes = sorted({max(1, min(256, int(s))) for s in (icon_sizes or ICON_SIZES)})
        prepared = [_icon_base(prepared[0], sizes[-1])]
        params["sizes"] = [(s, s) for s in sizes]
    if len(prepared) > 1:
        params.update(save_all=True, append_images=prepared[1:], duration=pic.durations[: len(prepared)])
        if pic.loop is not None:
            params["loop"] = pic.loop
        elif key != "gif":
            params["loop"] = 1
        if key == "gif":
            params["disposal"] = 2
    buf = io.BytesIO()
    try:
        prepared[0].save(buf, fmt.pil, **params)
    except Exception:
        if not tables:
            raise
        # The source's tables don't suit this picture (a grayscale JPEG made colour, say): use the quality.
        for name in pic.jpeg_tables:
            params.pop(name, None)
        params["quality"] = q
        buf = io.BytesIO()
        prepared[0].save(buf, fmt.pil, **params)
    return buf.getvalue(), notes


# ------------------------------------------------------------------------ resizing


def fit_size(w: int, h: int, width: int = 0, height: int = 0, percent: float = 0, mode: str = "fit",
             upscale: bool = False) -> Tuple[int, int]:
    """The new size. ``fit``: within width × height keeping the shape (a 0 side is free); ``exact``: exactly
    width × height (with one side 0, the other follows the shape); ``fill``: covers width × height, then
    the overflow is cropped. ``percent`` scales both sides. Only ``fit`` refuses to enlarge, unless
    ``upscale``."""
    if percent and percent > 0:
        s = float(percent) / 100
        return max(1, round(w * s)), max(1, round(h * s))
    width, height = max(0, int(width or 0)), max(0, int(height or 0))
    if not width and not height:
        raise ValueError("Give a width, a height or a percent.")
    if mode == "fill":
        if not (width and height):
            raise ValueError('"fill" needs both a width and a height.')
        return width, height
    if mode == "exact" and width and height:
        return width, height
    s = min(width / w if width else math.inf, height / h if height else math.inf)
    if mode == "fit" and not upscale:
        s = min(s, 1.0)
    return max(1, round(w * s)), max(1, round(h * s))


def shrink_hint(w: int, h: int, size: Tuple[int, int], mode: str) -> Tuple[int, int]:
    """The smallest decode size a resize to ``size`` can start from."""
    if mode == "fill":
        s = max(size[0] / w, size[1] / h)
        return math.ceil(w * s), math.ceil(h * s)
    return size


def resize(pic: Picture, size: Tuple[int, int], mode: str = "fit") -> Picture:
    if mode == "fill":
        frames = [ImageOps.fit(f, size, method=LANCZOS) for f in pic.frames]
    else:
        frames = [f if f.size == size else f.resize(size, LANCZOS, reducing_gap=3.0) for f in pic.frames]
    return pic.with_frames(frames)


# ------------------------------------------------------------------------- cropping


def parse_ratio(text: str) -> float:
    value = str(text or "").strip().lower().replace(" ", "")
    m = re.fullmatch(r"(\d+(?:\.\d+)?)[:x/](\d+(?:\.\d+)?)", value)
    try:
        ratio = float(m.group(1)) / float(m.group(2)) if m else float(value)
    except (ValueError, ZeroDivisionError):
        ratio = 0
    if not ratio or ratio <= 0 or not math.isfinite(ratio):
        raise ValueError(f'"{text}" isn\'t an aspect ratio. Use something like "16:9", "4:5" or "1:1".')
    return ratio


def aspect_box(size: Tuple[int, int], ratio: float, anchor: str = "center") -> Tuple[int, int, int, int]:
    w, h = size
    if w / h > ratio:
        cw, ch = max(1, round(h * ratio)), h
    else:
        cw, ch = w, max(1, round(w / ratio))
    x = {"left": 0, "right": w - cw}.get(anchor, (w - cw) // 2)
    y = {"top": 0, "bottom": h - ch}.get(anchor, (h - ch) // 2)
    if anchor in ("top-left", "top-right", "bottom-left", "bottom-right"):
        y = 0 if anchor.startswith("top") else h - ch
        x = 0 if anchor.endswith("left") else w - cw
    return x, y, x + cw, y + ch


def trim_box(img: Image.Image, tolerance: int = 12) -> Optional[Tuple[int, int, int, int]]:
    """The box inside plain borders (transparent, or the colour of the top-left pixel)."""
    if img.mode in ("RGBA", "LA") and img.getchannel("A").getpixel((0, 0)) == 0:
        return img.getchannel("A").getbbox()
    rgb = img.convert("RGB")
    bg = Image.new("RGB", rgb.size, rgb.getpixel((0, 0)))
    diff = ImageChops.difference(rgb, bg).convert("L").point(lambda v: 255 if v > tolerance else 0)
    return diff.getbbox()


def crop(pic: Picture, box: Tuple[int, int, int, int]) -> Picture:
    return pic.with_frames([f.crop(box) for f in pic.frames])


# ------------------------------------------------------------------------- turning


def rotate(pic: Picture, degrees: float = 0, flip: str = "none", fill: Optional[RGB] = (255, 255, 255)) -> Picture:
    """Turn clockwise by ``degrees`` (right angles move pixels exactly; other angles grow the canvas and fill
    the corners with ``fill``, or transparency when it's None), then flip."""
    d = float(degrees or 0) % 360
    right = abs(d - round(d / 90) * 90) < 1e-6
    frames = []
    for f in pic.frames:
        if right:
            turn = {90: Image.Transpose.ROTATE_270, 180: Image.Transpose.ROTATE_180, 270: Image.Transpose.ROTATE_90}.get(round(d) % 360)
            if turn is not None:
                f = f.transpose(turn)
        else:
            if fill is None:
                f = f.convert("RGBA")
                color: Union[int, Tuple[int, ...]] = (0, 0, 0, 0)
            else:
                if f.mode not in ("RGB", "RGBA", "L"):
                    f = f.convert("RGB")
                color = ImageColor.getcolor("#%02x%02x%02x" % fill, f.mode)
            f = f.rotate(-d, resample=Image.Resampling.BICUBIC, expand=True, fillcolor=color)
        if flip == "horizontal":
            f = f.transpose(Image.Transpose.FLIP_LEFT_RIGHT)
        elif flip == "vertical":
            f = f.transpose(Image.Transpose.FLIP_TOP_BOTTOM)
        frames.append(f)
    return pic.with_frames(frames)


# ------------------------------------------------------------------------- squeezing


#: Below this a lossy file looks worse than a smaller one, so aiming at a size shrinks the picture instead.
LOWEST_GOOD_QUALITY = 35


def squeeze(pic: Picture, key: str, target: int, *, quality: int, keep_metadata: bool, png_colors: int = 0,
            background: RGB = (255, 255, 255)) -> Tuple[bytes, Picture, int, List[str]]:
    """The best-looking file of format ``key`` that fits in ``target`` bytes: the highest quality that fits,
    and if even a low quality doesn't, a smaller picture. Returns (data, picture used, quality, notes)."""
    fmt = FORMATS[key]
    current = pic
    colors = png_colors
    while True:
        def at(q: int) -> Tuple[bytes, List[str]]:
            return encode(current, key, quality=q, keep_metadata=keep_metadata, png_colors=colors, small=True,
                          background=background)

        if fmt.lossy:
            data, notes = at(quality)
            if len(data) <= target:
                return data, current, quality, notes
            lo, hi, best = LOWEST_GOOD_QUALITY, quality - 1, None
            while lo <= hi:
                mid = (lo + hi) // 2
                trial = at(mid)
                if len(trial[0]) <= target:
                    best, lo = (trial, mid), mid + 1
                else:
                    hi = mid - 1
            if best is not None:
                (data, notes), q = best
                return data, current, q, notes
            smallest, _ = at(LOWEST_GOOD_QUALITY)
            used_quality = LOWEST_GOOD_QUALITY
        else:
            data, notes = at(quality)
            if len(data) <= target:
                return data, current, quality, notes
            if key == "png" and not colors:
                colors = 256
                continue
            smallest, used_quality = data, quality
        w, h = current.size
        if max(w, h) <= 16:
            raise ValueError(f"can't get it that small (it is still {len(smallest) // 1024} KB at {w}×{h})")
        s = max(0.3, min(0.95, math.sqrt(target / max(1, len(smallest))) * 0.95))
        current = resize(current, (max(1, round(w * s)), max(1, round(h * s))))
        quality = max(quality, used_quality)
