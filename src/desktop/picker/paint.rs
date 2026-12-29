use super::*;

// Colours are Win32 COLORREF (BGR). Use the same contrast pairs as Polaris.
pub(super) fn background() -> u32 {
    if LIGHT.get() { 0xFFF9F9 } else { 0x211514 }
}

struct Palette {
    panel: u32,
    hover: u32,
    text: u32,
    muted: u32,
    accent: u32,
    ink: u32,
    tint: u32,
    well: u32,
}

fn palette() -> Palette {
    if LIGHT.get() {
        Palette {
            panel: 0xF6EBEB,
            hover: 0xF4DCDF,
            text: 0x30211F,
            muted: 0x735858,
            accent: 0xCC4366,
            ink: 0xFFFFFF,
            tint: 0xFAE4EA,
            well: 0xE8E0DF,
        }
    } else {
        Palette {
            panel: 0x352725,
            hover: 0x493936,
            text: 0xFCF6F5,
            muted: 0xCDB3B2,
            accent: 0xFFA6BA,
            ink: 0x2A1616,
            tint: 0x573531,
            well: 0x150D0C,
        }
    }
}

fn rect(x: i32, y: i32, width: i32, height: i32) -> RECT {
    RECT {
        left: x,
        top: y,
        right: x + width,
        bottom: y + height,
    }
}

fn inset(r: RECT, d: i32) -> RECT {
    RECT {
        left: r.left + d,
        top: r.top + d,
        right: r.right - d,
        bottom: r.bottom - d,
    }
}

fn fit(r: RECT, w: i32, h: i32) -> RECT {
    let scale = ((r.right - r.left) as f32 / w as f32).min((r.bottom - r.top) as f32 / h as f32);
    let (w, h) = (
        (scale * w as f32).round() as i32,
        (scale * h as f32).round() as i32,
    );
    rect((r.left + r.right - w) / 2, (r.top + r.bottom - h) / 2, w, h)
}

pub(super) struct Thumbnail {
    id: isize,
    tile: usize,
}
impl Drop for Thumbnail {
    fn drop(&mut self) {
        unsafe {
            DwmUnregisterThumbnail(self.id);
        }
    }
}

impl Thumbnail {
    fn new(host: HWND, source: usize, tile: usize, bounds: RECT) -> Option<Self> {
        unsafe {
            let mut id = 0;
            if DwmRegisterThumbnail(host, source as _, &mut id) < 0 {
                return None;
            }
            let thumb = Self { id, tile };
            let mut size = SIZE::default();
            if DwmQueryThumbnailSourceSize(id, &mut size) < 0 || size.cx <= 0 || size.cy <= 0 {
                return None;
            }
            let properties = DWM_THUMBNAIL_PROPERTIES {
                dwFlags: DWM_TNP_RECTDESTINATION | DWM_TNP_VISIBLE,
                rcDestination: fit(bounds, size.cx, size.cy),
                fVisible: 1,
                ..Default::default()
            };
            (DwmUpdateThumbnailProperties(id, &properties) >= 0).then_some(thumb)
        }
    }
}

impl Picker {
    fn px(&self, n: i32) -> i32 {
        (n as f32 * self.scale).round() as i32
    }
    fn scaled(&self, r: RECT) -> RECT {
        RECT {
            left: self.px(r.left),
            top: self.px(r.top),
            right: self.px(r.right),
            bottom: self.px(r.bottom),
        }
    }

    fn tile(&self, i: usize) -> RECT {
        let n = self.visible().len();
        if n == 1 {
            return rect(136, 76, 496, 332);
        }
        if n == 2 {
            return rect(20 + i as i32 * 370, 122, 358, 240);
        }
        let row = (i / COLUMNS) as i32;
        let cols = (n - row as usize * COLUMNS).min(COLUMNS) as i32;
        let x = 20 + (3 - cols) * 123 + (i % COLUMNS) as i32 * 247;
        rect(x, if n == 3 { 151 } else { 76 + row * 172 }, 234, 160)
    }

    fn preview(&self, i: usize) -> RECT {
        let mut r = inset(self.tile(i), 6);
        r.bottom -= 32;
        r
    }

    pub(super) fn previews(&mut self) {
        self.thumbs.clear();
        for i in 0..self.visible().len() {
            if let Source::Window { hwnd, .. } = self.visible()[i].source
                && let Some(t) = Thumbnail::new(self.hwnd, hwnd, i, self.scaled(self.preview(i)))
            {
                self.thumbs.push(t);
            }
        }
    }

    // Painting and hit-testing use the same DPI-scaled bounds.
    fn controls(&self, mut add: impl FnMut(Action, RECT, &str, bool, bool)) {
        let audio = matches!(self.tab, Tab::Sound(_));
        if audio {
            add(
                Action::Displays,
                rect(20, 14, 116, 40),
                "‹   Экраны",
                true,
                false,
            );
        } else {
            add(
                Action::Windows,
                rect(24, 18, 104, 34),
                "Окна",
                true,
                self.tab == Tab::Windows,
            );
            add(
                Action::Displays,
                rect(130, 18, 112, 34),
                "Экраны",
                true,
                self.tab == Tab::Displays,
            );
        }
        let pages = self.entries.len().div_ceil(PAGE);
        add(
            Action::Refresh,
            rect(if pages > 1 { 478 } else { 630 }, 16, 118, 38),
            "Обновить",
            true,
            false,
        );
        if pages > 1 {
            add(
                Action::Previous,
                rect(610, 16, 36, 38),
                "‹",
                self.page > 0,
                false,
            );
            add(
                Action::Next,
                rect(712, 16, 36, 38),
                "›",
                self.page + 1 < pages,
                false,
            );
        }
        for i in 0..self.visible().len() {
            add(
                Action::Tile(i),
                self.tile(i),
                "",
                true,
                self.selection == Some(i),
            );
        }
        add(
            Action::Cancel,
            rect(if audio { 346 } else { 464 }, 438, 106, 40),
            "Отмена",
            true,
            false,
        );
        if audio {
            add(
                Action::Silent,
                rect(462, 438, 116, 40),
                "Без звука",
                true,
                false,
            );
        }
        let label = if self.tab == Tab::Displays && self.sound {
            "Выбрать звук"
        } else {
            "Начать показ"
        };
        add(
            Action::Confirm,
            rect(588, 438, 160, 40),
            label,
            self.chosen().is_some(),
            false,
        );
    }

    pub(super) fn hit(&self, (x, y): (i32, i32)) -> Option<Action> {
        let mut hit = None;
        self.controls(|action, bounds, _, enabled, _| {
            let r = self.scaled(bounds);
            if enabled && (r.left..r.right).contains(&x) && (r.top..r.bottom).contains(&y) {
                hit = Some(action);
            }
        });
        hit
    }

    fn box_at(&self, dc: HDC, r: RECT, color: u32, radius: i32) {
        let r = self.scaled(r);
        let d = self.px(radius * 2);
        unsafe {
            SetDCBrushColor(dc, color);
            RoundRect(dc, r.left, r.top, r.right, r.bottom, d, d);
        }
    }

    fn label(&self, dc: HDC, r: RECT, text: &str, color: u32, size: i32, center: bool) {
        let line: Vec<_> = text.encode_utf16().collect();
        let mut r = self.scaled(r);
        let align = if center { DT_CENTER } else { DT_LEFT };
        unsafe {
            let font = CreateFontW(
                -self.px(size),
                0,
                0,
                0,
                if size >= 14 { 600 } else { 400 },
                0,
                0,
                0,
                DEFAULT_CHARSET as _,
                0,
                0,
                CLEARTYPE_QUALITY as _,
                0,
                w!("Segoe UI"),
            );
            let old = SelectObject(dc, font);
            SetTextColor(dc, color);
            DrawTextW(
                dc,
                line.as_ptr(),
                line.len() as i32,
                &mut r,
                DT_SINGLELINE | DT_VCENTER | DT_NOPREFIX | DT_END_ELLIPSIS | align,
            );
            SelectObject(dc, old);
            DeleteObject(font);
        }
    }

    pub(super) fn content(&self, dc: HDC) {
        let c = palette();
        let audio = matches!(self.tab, Tab::Sound(_));
        unsafe {
            SetBkMode(dc, TRANSPARENT as _);
            SelectObject(dc, GetStockObject(NULL_PEN));
            SelectObject(dc, GetStockObject(DC_BRUSH));
        }
        self.box_at(dc, rect(0, 0, WIDTH + 1, HEIGHT + 1), background(), 0);
        if audio {
            self.label(
                dc,
                rect(152, 14, 312, 40),
                "Звук для экрана",
                c.text,
                18,
                false,
            );
        } else {
            self.box_at(dc, rect(20, 14, 226, 42), c.panel, 12);
        }
        if self.entries.len() > PAGE {
            let number = format!("{} / {}", self.page + 1, self.entries.len().div_ceil(PAGE));
            self.label(dc, rect(646, 16, 66, 38), &number, c.muted, 13, true);
        }
        if self.entries.is_empty() {
            self.label(
                dc,
                rect(40, 187, 688, 42),
                "Нет доступных источников",
                c.text,
                20,
                true,
            );
            self.label(
                dc,
                rect(40, 230, 688, 32),
                "Разверните нужное окно и обновите список",
                c.muted,
                15,
                true,
            );
        }
        self.controls(|a, r, text, enabled, active| {
            let hot = self.hover == Some(a);
            let surface = if active {
                c.tint
            } else if hot {
                c.hover
            } else {
                c.panel
            };
            if let Action::Tile(i) = a {
                let entry = &self.visible()[i];
                if active {
                    self.box_at(dc, r, c.accent, 13)
                }
                self.box_at(dc, if active { inset(r, 2) } else { r }, surface, 11);
                let preview = self.preview(i);
                self.box_at(dc, preview, c.well, 7);
                if let Source::Display {
                    bounds: [x, y, right, bottom],
                    number,
                    ..
                } = entry.source
                {
                    // Never read the desktop just to preview a monitor.
                    let mut area = inset(preview, 16);
                    area.bottom -= 12;
                    let panel = fit(area, right - x, bottom - y);
                    let center = (panel.left + panel.right) / 2;
                    let edge = if active { c.accent } else { c.muted };
                    self.box_at(dc, rect(center - 4, panel.bottom, 8, 10), edge, 0);
                    self.box_at(dc, rect(center - 23, panel.bottom + 9, 46, 3), edge, 1);
                    self.box_at(dc, panel, edge, 8);
                    self.box_at(dc, inset(panel, 3), c.tint, 6);
                    let label = if number > 0 {
                        number.to_string()
                    } else {
                        (self.page * PAGE + i + 1).to_string()
                    };
                    self.label(dc, panel, &label, edge, 32, true);
                } else if !self.thumbs.iter().any(|t| t.tile == i) {
                    self.label(dc, preview, "Нет предпросмотра", c.muted, 13, true);
                }
                let mut name = rect(r.left + 12, r.bottom - 37, r.right - r.left - 24, 33);
                if active {
                    name.right -= 24;
                    self.label(
                        dc,
                        rect(name.right, name.top, 24, 33),
                        "✓",
                        c.accent,
                        18,
                        true,
                    );
                }
                self.label(
                    dc,
                    name,
                    &entry.name,
                    if active { c.accent } else { c.text },
                    14,
                    false,
                );
            } else {
                let main = a == Action::Confirm && enabled;
                let fill = if main { c.accent } else { surface };
                let ink = if main {
                    c.ink
                } else if active {
                    c.accent
                } else if !enabled {
                    c.muted
                } else {
                    c.text
                };
                if main && hot {
                    self.box_at(dc, inset(r, -2), c.text, 12)
                }
                self.box_at(dc, r, fill, 10);
                let size = if matches!(a, Action::Previous | Action::Next) {
                    24
                } else {
                    15
                };
                self.label(dc, r, text, ink, size, true);
            }
        });
        let (title, detail) = match self.tab {
            Tab::Sound(_) => ("Выберите приложение", "Зрители услышат звук только из него"),
            Tab::Displays if self.sound => {
                ("Видно весь экран", "Дальше выберите приложение для звука")
            }
            Tab::Displays => ("Видно весь экран", "Включая уведомления · Без звука"),
            Tab::Windows if self.sound => (
                "Со звуком приложения",
                "Могут быть слышны другие его окна и вкладки",
            ),
            _ => ("Только выбранное окно", "Без звука приложения"),
        };
        self.label(dc, rect(22, 434, 314, 24), title, c.text, 15, false);
        self.label(
            dc,
            rect(22, 457, if audio { 312 } else { 432 }, 24),
            detail,
            c.muted,
            13,
            false,
        );
    }

    pub(super) fn paint(&self) {
        unsafe {
            let mut ps = PAINTSTRUCT::default();
            let dest = BeginPaint(self.hwnd, &mut ps);
            let dc = CreateCompatibleDC(dest);
            let (w, h) = (self.px(WIDTH), self.px(HEIGHT));
            let image = CreateCompatibleBitmap(dest, w, h);
            if !dc.is_null() && !image.is_null() {
                let old = SelectObject(dc, image);
                self.content(dc);
                BitBlt(dest, 0, 0, w, h, dc, 0, 0, SRCCOPY);
                SelectObject(dc, old);
            }
            DeleteObject(image);
            DeleteDC(dc);
            EndPaint(self.hwnd, &ps);
        }
    }
}
