# Design

Bright gig posters printed in one deep blue ink. The owner, cut out and wearing the clothes, is the star. The owner asked for life and color after finding the earlier dark version dull and AI-looking, so don't drift back to dark panels, grey text and rows of boxes.

## Color

- Ink `#17205C` for all text, buttons and borders. White page, `#EFF3FC` for quiet panels.
- Papers: marigold `#F6B21B`, tomato `#FF6B4A`, sky `#8CC6F2`, green `#45BF83`, pink `#F5A9C4`. Ink reads on all five; white text does not, so it never goes on them.
- `--room` is the page's color: looks sky, closet pink, overview green, shop tomato, me sky. On Today it follows the outfit shown.
- `paperPicker` chooses the paper behind clothes: clear of every piece's color first, then the least used and not a neighbor's. Closet tiles use the same papers, softened.
- One light theme only.

## Type

- Anybody, wide and heavy, for the name, titles and outfit names. Hanken Grotesk for everything else.
- Sentence case. No small labels above headings, no dots or dashes joining details, no emoji as icons.

## Layout

- Each tab opens with a full-width band of its color holding the title and main action. Content sits on white below.
- Posters: the figure stands on a soft shadow and its head breaks the top edge.
- Overview hangs the clothes on a rail by color. Bars are a single green.
- Corners: 22px for posters and panels, 12px for fields, full round for buttons.

## Motion

One moment: on Today, a new outfit steps in as the room changes color. Clothes tilt slightly on hover. On a poster, the piece under the pointer stays lit while the rest fades, and a small white card shows its details. Nothing moves on first load, and reduced motion turns it all off.
