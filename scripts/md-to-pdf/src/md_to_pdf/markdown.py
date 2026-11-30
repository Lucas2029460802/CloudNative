"""Turn report Markdown into the HTML page that Chromium prints."""

import html
import re
import unicodedata
from functools import partial
from importlib.resources import files
from string import Template
lazy from pathlib import Path  # annotations only

from markdown_it import MarkdownIt
from markdown_it.rules_inline import emphasis
from markdown_it.rules_inline.state_inline import Scanned, StateInline
lazy from markdown_it.rules_core import StateCore  # annotations only

ASSETS = files("md_to_pdf") / "assets"

CJK = re.compile(
    r"[\u1100-\u11ff\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef\U00020000-\U0003ffff]"
)
CODE = re.compile(r"(```.*?```|`[^`\n]*`)", re.DOTALL)
MATH = re.compile(r"(?<!\\)\$\$.+?\$\$|(?<!\\)\$(?=\S)[^$\n]*?(?<=\S)\$", re.DOTALL)


def cjk_scan_delims(state: StateInline, start: int, can_split_word: bool, /) -> Scanned:  # noqa: FBT001
    """Let ``**`` runs open or close next to CJK text such as ``）``, ``。`` or ``后``.

    CommonMark needs a space beside punctuation there, so ``**（x）**后`` stays literal.  A run
    never closes after an opening bracket or opens before a closing one, so nesting is kept.
    """
    found = StateInline.scanDelims(state, start, can_split_word)
    end = start + found.length
    before = state.src[start - 1] if start > 0 else " "
    after = state.src[end] if end < state.posMax else " "
    if state.src[start] != "*" or found.length < 2 or not (CJK.match(before) or CJK.match(after)):  # noqa: PLR2004
        return found
    return found._replace(
        can_open=found.can_open
        or not (after.isspace() or unicodedata.category(after) in {"Pe", "Pf"}),
        can_close=found.can_close
        or not (before.isspace() or unicodedata.category(before) in {"Ps", "Pi"}),
    )


def cjk_emphasis(state: StateInline, silent: bool) -> bool:  # noqa: FBT001
    """Run the stock ``emphasis`` rule with :func:`cjk_scan_delims` on this parse only."""
    if state.src[state.pos] == "*":
        state.scanDelims = partial(cjk_scan_delims, state)  # type: ignore[method-assign]
    return emphasis.tokenize(state, silent)


def lone_dollar(state: StateCore) -> None:
    r"""Render an escaped ``\$`` in prose as ``<span>$</span>``; KaTeX never pairs it there."""
    for block in state.tokens:
        for token in block.children or []:
            if token.type == "text_special" and token.markup == "\\$":
                token.type, token.content = "html_inline", "<span>$</span>"


MD = MarkdownIt("commonmark").enable(["table", "strikethrough"])
MD.inline.ruler.at("emphasis", cjk_emphasis)
MD.core.ruler.before("text_join", "lone_dollar", lone_dollar)


def protect_math(text: str) -> tuple[str, list[str]]:
    """Swap formulas for plain tokens so Markdown leaves their underscores and backslashes alone."""
    found: list[str] = []

    def stash(match: re.Match[str]) -> str:
        found.append(match.group(0))
        return f"$MATHTOKEN{len(found) - 1}END$"  # flanks like the ``$`` it replaces

    parts = CODE.split(text)
    protected = "".join(part if i % 2 else MATH.sub(stash, part) for i, part in enumerate(parts))
    return protected, found


def render_body(text: str) -> str:
    """Render Markdown the way StackEdit does: CommonMark plus tables and strikethrough."""
    protected, formulas = protect_math(text)
    body: str = MD.render(protected).replace("<pre>", '<pre class="prism">')  # render() is Any
    for i, formula in enumerate(formulas):
        body = body.replace(f"$MATHTOKEN{i}END$", html.escape(formula, quote=False))
    return body


def build_page(md_path: Path) -> str:
    """Return a full HTML page for ``md_path``; relative links resolve next to the file."""
    page = Template((ASSETS / "page.html").read_text(encoding="utf-8"))
    return page.substitute(
        title=html.escape(md_path.stem),
        base=md_path.resolve().parent.as_uri() + "/",
        style=(ASSETS / "report.css").read_text(encoding="utf-8"),
        body=render_body(md_path.read_text(encoding="utf-8")),
    )
