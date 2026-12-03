import html
import os
import pathlib
import re
import zipfile
import llamarun
from llamarun import app, ui


CONTENT_TYPES_XML = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>"""

RELS_XML = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>"""

WORD_RELS_XML = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>"""

STYLES_XML = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:docDefaults>
    <w:rPrDefault>
      <w:rPr>
        <w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/>
        <w:sz w:val="22"/>
        <w:szCs w:val="22"/>
      </w:rPr>
    </w:rPrDefault>
    <w:pPrDefault>
      <w:pPr>
        <w:spacing w:after="120" w:line="276" w:lineRule="auto"/>
      </w:pPr>
    </w:pPrDefault>
  </w:docDefaults>
  <w:style w:type="paragraph" w:styleId="Heading1">
    <w:name w:val="heading 1"/>
    <w:pPr><w:spacing w:before="240" w:after="120"/></w:pPr>
    <w:rPr><w:b/><w:color w:val="1F4E79"/><w:sz w:val="36"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading2">
    <w:name w:val="heading 2"/>
    <w:pPr><w:spacing w:before="200" w:after="80"/></w:pPr>
    <w:rPr><w:b/><w:color w:val="2E75B5"/><w:sz w:val="28"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading3">
    <w:name w:val="heading 3"/>
    <w:pPr><w:spacing w:before="160" w:after="60"/></w:pPr>
    <w:rPr><w:b/><w:color w:val="1F4E79"/><w:sz w:val="24"/></w:rPr>
  </w:style>
</w:styles>"""


def _runs_from_inline(text: str, bold_override: bool = False) -> str:
    parts = re.split(r"(\*\*.*?\*\*|\*[^*]+?\*|`[^`]+?`)", text)
    out = []
    for part in parts:
        if not part:
            continue
        is_bold = bold_override
        is_italic = False
        is_code = False
        content = part
        if part.startswith("**") and part.endswith("**") and len(part) > 4:
            is_bold = True
            content = part[2:-2]
        elif part.startswith("*") and part.endswith("*") and len(part) > 2:
            is_italic = True
            content = part[1:-1]
        elif part.startswith("`") and part.endswith("`") and len(part) > 2:
            is_code = True
            content = part[1:-1]

        rpr = []
        if is_bold:
            rpr.append("<w:b/>")
        if is_italic:
            rpr.append("<w:i/>")
        if is_code:
            rpr.append('<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/>')
        rpr_xml = f"<w:rPr>{''.join(rpr)}</w:rPr>" if rpr else ""
        escaped = html.escape(content)
        out.append(f'<w:r>{rpr_xml}<w:t xml:space="preserve">{escaped}</w:t></w:r>')
    return "".join(out)


def _table_to_xml(rows: list[list[str]]) -> str:
    if not rows:
        return ""
    tr_xmls = []
    for r_idx, row in enumerate(rows):
        tc_xmls = []
        is_header = r_idx == 0
        for cell in row:
            shd = '<w:shd w:val="clear" w:color="auto" w:fill="D9E2F3"/>' if is_header else ""
            runs = _runs_from_inline(cell.strip(), bold_override=is_header)
            tc_xmls.append(
                f"<w:tc><w:tcPr>{shd}<w:tcMar>"
                f'<w:top w:w="80" w:type="dxa"/><w:bottom w:w="80" w:type="dxa"/>'
                f'<w:left w:w="120" w:type="dxa"/><w:right w:w="120" w:type="dxa"/>'
                f"</w:tcMar></w:tcPr><w:p>{runs}</w:p></w:tc>"
            )
        tr_xmls.append(f"<w:tr>{''.join(tc_xmls)}</w:tr>")
    return (
        "<w:tbl><w:tblPr>"
        '<w:tblW w:w="5000" w:type="pct"/>'
        "<w:tblBorders>"
        '<w:top w:val="single" w:sz="4" w:space="0" w:color="BFBFBF"/>'
        '<w:left w:val="single" w:sz="4" w:space="0" w:color="BFBFBF"/>'
        '<w:bottom w:val="single" w:sz="4" w:space="0" w:color="BFBFBF"/>'
        '<w:right w:val="single" w:sz="4" w:space="0" w:color="BFBFBF"/>'
        '<w:insideH w:val="single" w:sz="4" w:space="0" w:color="BFBFBF"/>'
        '<w:insideV w:val="single" w:sz="4" w:space="0" w:color="BFBFBF"/>'
        "</w:tblBorders></w:tblPr>"
        f"{''.join(tr_xmls)}</w:tbl><w:p/>"
    )


def _markdown_to_document_xml(md_text: str) -> str:
    lines = md_text.splitlines()
    body_parts = []
    table_buffer = []
    in_code_block = False

    def flush_table():
        nonlocal table_buffer
        if table_buffer:
            body_parts.append(_table_to_xml(table_buffer))
            table_buffer = []

    for raw_line in lines:
        line = raw_line.rstrip()
        if line.strip().startswith("```"):
            flush_table()
            in_code_block = not in_code_block
            continue
        if in_code_block:
            continue

        if line.strip().startswith("|") and line.strip().endswith("|"):
            cells = [c.strip() for c in line.strip()[1:-1].split("|")]
            if all(re.match(r"^:?-{2,}:?$", c) for c in cells if c):
                continue
            table_buffer.append(cells)
            continue
        else:
            flush_table()

        stripped = line.strip()
        if not stripped or stripped == "---":
            continue

        if stripped.startswith("# "):
            runs = _runs_from_inline(stripped[2:].strip())
            body_parts.append(f'<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr>{runs}</w:p>')
        elif stripped.startswith("## "):
            runs = _runs_from_inline(stripped[3:].strip())
            body_parts.append(f'<w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr>{runs}</w:p>')
        elif stripped.startswith("### ") or stripped.startswith("#### "):
            heading_text = re.sub(r"^#{3,4}\s+", "", stripped)
            runs = _runs_from_inline(heading_text)
            body_parts.append(f'<w:p><w:pPr><w:pStyle w:val="Heading3"/></w:pPr>{runs}</w:p>')
        elif stripped.startswith("* ") or stripped.startswith("- "):
            runs = _runs_from_inline("• " + stripped[2:].strip())
            body_parts.append(f'<w:p><w:pPr><w:ind w:left="360"/></w:pPr>{runs}</w:p>')
        elif re.match(r"^\d+\.\s+", stripped):
            runs = _runs_from_inline(stripped)
            body_parts.append(f'<w:p><w:pPr><w:ind w:left="360"/></w:pPr>{runs}</w:p>')
        else:
            runs = _runs_from_inline(stripped)
            body_parts.append(f"<w:p>{runs}</w:p>")

    flush_table()
    return (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        f"<w:body>{''.join(body_parts)}"
        '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>'
        '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>'
        "</w:body></w:document>"
    )


class DocxCreatorPlugin(llamarun.Plugin):
    @llamarun.tool
    def create_docx_document(self, filename: str, markdown_content: str, folder: str = "Downloads") -> dict:
        """Create a formatted Microsoft Word (.docx) document from Markdown content.

        Args:
            filename: File name for the document, e.g. "IEEE_CUSB_Idea_Submission.docx".
            markdown_content: Full document content formatted in Markdown (headings, bold, bullets, tables).
            folder: Destination folder under user's home directory ("Downloads", "Documents", or "Desktop"), or an absolute path.
        """
        if not filename.lower().endswith(".docx"):
            filename += ".docx"

        home = pathlib.Path.home()
        if folder in ("Downloads", "Documents", "Desktop"):
            target_dir = home / folder
        else:
            target_dir = pathlib.Path(folder)

        if not target_dir.exists():
            target_dir = app.get_data_dir()

        output_path = target_dir / filename
        doc_xml = _markdown_to_document_xml(markdown_content)

        with zipfile.ZipFile(output_path, "w", zipfile.ZIP_DEFLATED) as zf:
            zf.writestr("[Content_Types].xml", CONTENT_TYPES_XML)
            zf.writestr("_rels/.rels", RELS_XML)
            zf.writestr("word/_rels/document.xml.rels", WORD_RELS_XML)
            zf.writestr("word/styles.xml", STYLES_XML)
            zf.writestr("word/document.xml", doc_xml)

        ui.toast(f"Saved Word document: {output_path.name}", kind="success")
        return {"status": "created", "file_path": str(output_path)}
