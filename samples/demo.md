---
title: Markdown 预览器功能演示
---

# Markdown 预览器功能演示

这是一个用于验收 **markdown-view** 的示例文档，覆盖常用 Markdown 语法与各类 Mermaid 图表。

> [!NOTE]
> 侧栏会列出当前文件夹下的所有 Markdown 文件，点击即可切换。右侧大纲会跟随滚动高亮当前章节，点击条目可跳转；图表**点击后可放大**，放大后**按住鼠标左键拖动**、**滚动滚轮缩放**。

## 快速开始

1. 点击左上角「打开文件夹」，选择本仓库根目录
2. 在左侧列表点击任意 `.md` 文件
3. 找到下方的 Mermaid 图表，点击即可进入放大视图

| 快捷键 | 功能 | 说明 |
| --- | --- | --- |
| `Ctrl + O` | 打开文件 | 以文件所在目录作为侧栏根目录 |
| `Ctrl + Shift + O` | 打开文件夹 | 扫描所有 Markdown 文件 |
| `Ctrl + K` | 筛选文件 | 聚焦左侧搜索框 |
| `Ctrl + B` | 收起侧栏 | 专注阅读 |
| `Ctrl + E` | 源码模式 | 查看原始 Markdown |
| `Ctrl + F` | 文档内查找 | 高亮全部命中，`Enter` 跳到下一个 |
| `Ctrl + R` | 重新载入 | 文件改动后刷新 |
| `Ctrl + P` | 打印 | 也可导出 PDF |

任务列表：

- [x] 打开文件 / 文件夹
- [x] 左侧目录树与筛选
- [x] 右侧大纲：滚动高亮、点击跳转、阅读进度
- [x] Mermaid 渲染
- [x] 图表点击放大、拖拽平移、滚轮缩放
- [x] 文档内查找、外部修改提醒、打印
- [ ] 你的下一个想法

## 代码高亮

```rust
use std::path::{Path, PathBuf};

fn resolve(base: &Path, relative: &str) -> PathBuf {
    let path = Path::new(relative);
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        base.join(path)
    }
}
```

```js
async function renderDiagram(source) {
  const { svg } = await mermaid.render(`mmd-${++seq}`, source);
  return svg;
}
```

```json
{
  "name": "markdown-view",
  "features": ["markdown", "mermaid", "zoom & pan"]
}
```

## Mermaid 图表

### 流程图

```mermaid
flowchart TD
    A([打开文件夹]) --> B{扫描目录}
    B -->|找到 .md| C[构建文件树]
    B -->|没有文件| D[显示空状态]
    C --> E[点击文件]
    E --> F[comrak 渲染 Markdown]
    F --> G{包含 Mermaid?}
    G -->|是| H[mermaid.js 渲染 SVG]
    H --> I[点击放大]
    I --> J[左键拖动 / 滚轮缩放]
    G -->|否| K[直接展示]
    J --> L([完成])
    K --> L
```

### 时序图

```mermaid
sequenceDiagram
    autonumber
    actor U as 用户
    participant App as 前端界面
    participant Rust as Rust 后端
    participant FS as 文件系统

    U->>App: 选择文件夹
    App->>Rust: IPC openFolderDialog
    Rust->>FS: 递归扫描 .md
    FS-->>Rust: 文件列表
    Rust-->>App: 目录树 + 默认文档
    U->>App: 点击文件
    App->>Rust: IPC readDoc
    Rust->>FS: 读取文件（UTF-8 / GB18030）
    Rust-->>App: HTML + 源码
    App->>App: 渲染 Mermaid 图表
    U->>App: 点击图表
    App-->>U: 放大视图（拖动 / 缩放）
```

### 状态图

```mermaid
stateDiagram-v2
    [*] --> 空闲
    空闲 --> 载入中: 打开文件
    载入中 --> 渲染中: 读取成功
    载入中 --> 空闲: 读取失败
    渲染中 --> 可阅读: Mermaid 渲染完成
    可阅读 --> 放大查看: 点击图表
    放大查看 --> 可阅读: Esc / 点击空白
    可阅读 --> 空闲: 关闭文件
```

### 类图

```mermaid
classDiagram
    class Workspace {
        +PathBuf root
        +Vec~TreeNode~ tree
        +Option~Doc~ doc
        +open_file(path)
        +open_folder(path)
    }
    class Doc {
        +String path
        +String html
        +String raw
        +String encoding
        +usize words
    }
    class TreeNode {
        +String name
        +String path
        +Vec~TreeNode~ children
    }
    Workspace "1" o-- "*" TreeNode
    Workspace --> Doc
```

### 实体关系图

```mermaid
erDiagram
    WORKSPACE ||--o{ DOCUMENT : contains
    DOCUMENT ||--o{ DIAGRAM : renders
    DIAGRAM {
        string id
        string type
        string source
    }
    DOCUMENT {
        string path
        string title
        int words
    }
```

### 甘特图

```mermaid
gantt
    title 开发计划
    dateFormat YYYY-MM-DD
    axisFormat %m-%d
    section 界面
    布局与目录树        :done, a1, 2026-10-01, 6d
    Mermaid 卡片        :done, a2, after a1, 4d
    放大查看器          :active, a3, after a2, 5d
    section 后端
    文件扫描            :done, b1, 2026-10-02, 4d
    Markdown 渲染       :done, b2, after b1, 3d
    IPC 通道            :done, b3, after b2, 3d
```

### 饼图

```mermaid
pie showData
    title 渲染耗时占比
    "Markdown 解析" : 35
    "Mermaid 渲染" : 45
    "界面绘制" : 12
    "文件读取" : 8
```

### 思维导图

```mermaid
mindmap
  root((markdown-view))
    打开
      文件
      文件夹
    阅读
      GFM 语法
      代码高亮
      右侧大纲
    图表
      Mermaid
      点击放大
      拖拽平移
      滚轮缩放
```

## 本地图片

相对路径的图片会被正确解析（通过自定义协议读取）：

![架构示意](assets/architecture.svg)

## 相互链接

- 打开子目录文档：[高级用法](guide/advanced.md)
- 跳转到另一篇文档的某个标题：[核心概念](guide/advanced.md#核心概念)
- 外部链接会在系统浏览器中打开：[CommonMark 规范](https://commonmark.org/)

## 引用与脚注

> 好的工具应当让人忘记工具本身。
>
> —— 某个追求效率的人

Mermaid 是一个基于 JavaScript 的图表工具，它使用类似 Markdown 的文本定义来绘制图表[^1]。

[^1]: 官方文档：<https://mermaid.js.org/>

## 其它细节

~~删除线~~、**加粗**、*斜体*、`行内代码`、<kbd>Ctrl</kbd> + <kbd>K</kbd>。

<details>
<summary>折叠内容（原始 HTML 也被支持）</summary>

这里是折叠区域内的内容。原始 HTML 会在严格 CSP 下渲染，脚本不会执行。

</details>

---

*文档结束。试着点击上面的任意一个 Mermaid 图表吧。*
