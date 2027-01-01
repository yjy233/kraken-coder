# 16 · Canvas 卡片与 Obsidian 画布

桌面端点击项目顶部的「打开画布」，Web 点击侧栏的「Canvas 预览」。在线会话也可以输入 `/canvas`。选择内置示例、粘贴 JSON，或打开 `.canvas`、`.json`、`.geojson` 文件。修改左侧 JSON 后点「预览」。这个入口只在本地显示，既不会把文件发送给模型，也不会改写原文件。离线 Demo 发送 `/canvas` 仍会在对话里生成示例图表。

![在本地预览 Obsidian 笔记、分组和连线](design/kraken-obsidian.png)

## 从列表开始

把下面的内容粘到预览框。点标题打开原文，输入关键词筛选列表。要让模型生成同样的卡片，可以说「用 render_canvas 输出 type 为 list 的卡片，每条带标题、摘要、来源和原文网址」。

```json
{
  "type": "list",
  "title": "参考资料",
  "searchable": true,
  "items": [
    {"title":"JSON Canvas 1.0","tag":"规范","description":"节点和连线定义","url":"https://jsoncanvas.org/spec/1.0/"},
    {"title":"Natural Earth","tag":"地图","description":"离线底图数据","url":"https://www.naturalearthdata.com/"}
  ]
}
```

在线模型可调用 `render_canvas`，也可在回答中输出标有 `canvas`、`jsoncanvas` 或 `geojson` 的 Markdown 代码块。普通 `json` 代码块仅在识别到可用的节点图时转成画布。工具、回答和本地文件使用[同一解析器](../src/client/canvas-model.js)。可用 `format` 代替 `type`，也可将结构放进 `data` 或 `content` 中。源码按钮保留原始数据，便于复查、复制和重新预览。

## 类型与字段

| 类型 | 常用字段和操作 |
| --- | --- |
| `list`、`card`、`cards`、`steps`、`timeline`、`checklist` | 单张卡片直接写字段，其余用 `items`。条目支持文本或带 `title`、`description`、`image`、`url`、`tag`、`date`、`checked` 的对象。勾选只改变当前预览 |
| `image`、`gallery`、`carousel` | 单图用 `src`，图集和轮播用 `images`，可混合路径和带 `src`、`caption`、`alt` 的对象。点图放大 |
| `map`、`geo`、`route`、`geojson` | `markers`、`center`、`zoom`、`route`，或直接提供 GeoJSON 的点、线、多边形及其集合。点击地点可查看说明和图片 |
| `chart` | `chartType` 可用 `bar`、`line`、`area`、`pie`、`donut`、`scatter`、`radar`、`combo`。支持横向柱形和堆叠。分类轴用 `labels`，多组数据用 `series: [{name, data}]`。点图例切换系列 |
| `table` | 数组行搭配 `columns`，对象行可从首行推断列名。点击表头切换排序 |
| `metrics`、`progress` | 指标用 `items` 中的 `label`、`value`、`unit`、`change`。进度用 `value` 和可选的 `max` |
| `heading`、`text`、`quote`、`link`、`callout`、`divider` | 提供 `text` 或 `content`。链接用 `url`，分隔线无需文字 |
| `stack`、`grid`、`tabs`、`accordion` | 用 `blocks` 嵌套卡片。网格支持 `columns` 为 2、3 或 4。标签和折叠面板取子卡片的 `title` |
| `graph`、`jsoncanvas` | 接受 `nodes` 和 `edges`，可以直接打开 Obsidian 的 JSON Canvas。支持拖动画布、缩放和适应窗口 |
| `html`、`svg`、`markdown`、`code` | 用 `content` 提供内容，代码可指定 `language`。HTML、SVG 不运行脚本。Web 支持常用 Markdown 排版，桌面使用 GFM |

## 地图、地点图片和表格

```json
{
  "type": "tabs",
  "title": "两日行程",
  "blocks": [
    {"type":"map","title":"路线","connect":true,"markers":[
      {"name":"上海","lat":31.23,"lng":121.47,"image":"photos/shanghai.jpg"},
      {"name":"杭州","lat":30.27,"lng":120.15}
    ]},
    {"type":"table","title":"预算","columns":["项目","金额"],"rows":[["车票",120],["门票",80]]}
  ]
}
```

把示例图片路径换成项目中存在的文件。数组坐标按 `[经度, 纬度]` 排列。地图使用 [Natural Earth 公共领域陆地轮廓](https://www.naturalearthdata.com/downloads/110m-physical-vectors/110m-land/)，适合离线标记地点和绘制路线，街道细节需点击地点的地图链接查看。

## Obsidian JSON Canvas

以下示例可直接保存为 `notes.canvas`。按 [JSON Canvas 1.0](https://jsoncanvas.org/spec/1.0/) 的节点顺序绘制，支持 `text`、`file`、`link`、`group`，可选预设色或十六进制颜色。分组支持 `background` 和 `backgroundStyle` 的 `cover`、`ratio`、`repeat`。连线支持方向、两端箭头、颜色和文字。

```json
{
  "nodes": [
    {"id":"g","type":"group","x":-20,"y":-30,"width":580,"height":210,"label":"研究记录","color":"5"},
    {"id":"a","type":"text","x":0,"y":0,"width":200,"height":130,"text":"**观察**\n\n整理一条可复现的记录。"},
    {"id":"b","type":"file","x":310,"y":0,"width":220,"height":70,"file":"笔记.md","subpath":"#复现"},
    {"id":"c","type":"link","x":310,"y":85,"width":220,"height":70,"url":"https://jsoncanvas.org/"}
  ],
  "edges": [
    {"id":"e1","fromNode":"a","fromSide":"right","toNode":"b","toSide":"left","label":"记录","color":"4"},
    {"id":"e2","fromNode":"a","fromSide":"right","toNode":"c","toSide":"left","toEnd":"none"}
  ]
}
```

文件节点显示路径和可选的 `subpath`，图片文件可直接预览。相对路径从当前项目根解析，建议将 Obsidian 库根目录作为项目打开。预览不会递归读取笔记、运行插件或同步修改到 Obsidian。

## 导入和网络边界

- 本地文件最多 4 MB。模型工具调用的参数最多 100,000 字符，HTML、SVG、Markdown 和代码的正文各最多 60,000 字符。每张关系图最多 1,000 个节点和 2,000 条连线。组合卡片最多嵌套 10 层，总计最多 256 个区块。格式无效时可查看原文或纠正后再预览。
- 项目内图片沿用[原有图片权限](13-desktop-architecture.md#canvas-与图片)。外部 HTTPS 图片需点「加载图片」，也可使用内联位图。链接仅允许绝对 HTTP(S) 网址，点击后桌面端在当前会话的侧边浏览器打开，Web 在新标签页打开。
- 列表筛选、表格排序、地图选点、图例开关和缩放都属于本地交互。历史回放从原始数据重新绘制，不会重新调用模型。
