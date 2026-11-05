# 高级用法

本篇用于验证跨文件跳转与嵌套目录的扫描。

## 核心概念

### 目录树扫描

打开文件夹后，Rust 侧会递归扫描目录，只保留包含 Markdown 文件的子目录。默认跳过 `node_modules`、`target`、`.git` 等目录。

### 链接重写

渲染 Markdown 时，相对链接会被重写为应用内部路由：

- `*.md` → 内部打开
- 图片 / 附件 → `/files?p=...` 由自定义协议读取
- `http(s)://` → 系统浏览器

### 编码处理

| 编码 | 检测方式 |
| --- | --- |
| UTF-8 | 默认尝试 |
| UTF-8 BOM | BOM 识别 |
| UTF-16 | BOM 识别 |
| GB18030 | UTF-8 解码失败时回退 |

## 再看一个横向较宽的图表

```mermaid
flowchart LR
    subgraph 输入
        A1[单文件] --> B1[解析路径]
        A2[文件夹] --> B2[扫描目录]
        A3[拖拽] --> B3[识别类型]
    end
    subgraph 处理
        B1 --> C[读取字节]
        B2 --> C
        B3 --> C
        C --> D{编码检测}
        D -->|UTF-8| E[解码]
        D -->|GB18030| E
        E --> F[comrak GFM 渲染]
        F --> G[链接 / 图片重写]
    end
    subgraph 展示
        G --> H[HTML 注入]
        H --> I[Mermaid 渲染]
        I --> J[放大查看器]
    end
```

## 返回

回到 [功能演示](../demo.md)。
