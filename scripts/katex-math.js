/* global hexo */

'use strict';

// 在 Markdown 渲染前把 $...$ / $$...$$ 交给 KaTeX 预渲染，避免 marked 的
// smartypants、换行转换把 LaTeX（如 \, \underbrace{...}_{...} p'）改坏。
// 仅对 front-matter 中声明 math: true 的文章生效。

const katex = require('katex');

const PLACEHOLDER = /@@KATEXMATH(\d+)@@/g;

hexo.extend.filter.register('before_post_render', function (data) {
  if (!data.math) return data;

  const store = [];
  const render = (tex, displayMode) => {
    const source = tex.trim();
    if (!source) return '';
    let html;
    try {
      html = katex.renderToString(source, {
        displayMode,
        throwOnError: false,
        strict: 'ignore',
        // 只输出 HTML，避免摘要/meta description 抽取纯文本时把 MathML 与
        // TeX annotation 一起读进来，出现 “γ\gammaγ” 这类重复。
        output: 'html'
      });
    } catch (err) {
      hexo.log.warn(`[katex-math] 渲染失败：${err.message}，原文：${source}`);
      html = `<code>${source.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</code>`;
    }
    store.push(html);
    return `@@KATEXMATH${store.length - 1}@@`;
  };

  // 代码块内的 $ 不参与替换
  const segments = data.content.split(/(^```[\s\S]*?^```[ \t]*$)/m);
  data.content = segments
    .map((segment) => {
      if (/^```/.test(segment)) return segment;
      return segment
        .replace(/\$\$([\s\S]+?)\$\$/g, (_, tex) => render(tex, true))
        .replace(/\$([^$\n]+?)\$/g, (_, tex) => render(tex, false));
    })
    .join('');

  data.katexMathStore = store;
  return data;
}, 9);

hexo.extend.filter.register('after_post_render', function (data) {
  if (!data.katexMathStore) return data;
  data.content = data.content.replace(
    PLACEHOLDER,
    (_, index) => data.katexMathStore[Number(index)]
  );
  delete data.katexMathStore;
  return data;
}, 9);
