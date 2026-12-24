# 第三方声明

## 农历历表

`src/lunar.js` 中的 1900–2100 年农历大小月 / 闰月数据来自 **solarlunar 2.0.7**：

- 项目：https://github.com/yize/solarlunar
- 历表与原始算法作者：Ajing（JJonline@JJonline.Cn）
- 许可证：ISC License

本扩展只使用其中的农历历表数据，并用纯 ES Module 重写了公历转农历逻辑；没有打包 solarlunar 的节气、干支月日等其它功能。

```
ISC License

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
```
