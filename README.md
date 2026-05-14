# Image Compressor Web

本地图片压缩 WebUI，可以上传图片并指定目标文件大小，尽量保持原图质量压缩到目标大小以内。

## 使用

```bash
npm install
npm run app:start
```

打开浏览器访问：

```text
http://127.0.0.1:3000
```

查看运行状态：

```bash
npm run app:status
```

停止服务：

```bash
npm run app:stop
```

重启服务：

```bash
npm run app:restart
```

这些命令使用 Node 脚本管理进程，macOS、Linux、Windows 都可以使用。运行日志在：

```text
tmp/server.log
```

## 说明

- 支持 JPG、PNG、WebP、AVIF、TIFF 等 Sharp 可读取的图片格式。
- 原图已经小于目标大小时，会直接提供原图副本。
- 默认保持原格式；以清晰度优先压缩，成功结果必须小于等于目标大小。
- 截取模式会按勾选的中心保留比例输出多个版本，例如 `100%`、`90%`、`80%`、`70%`。
- 可选“指定最大宽高”，使用 cover（aspectFill）模式缩放，保持比例并裁切超出区域；默认按原图宽高比辅助填写。
- 多张图片或多个截取版本压缩完成后，会自动生成一个 ZIP，可批量下载全部成功结果。
- 临时上传和输出文件保存在 `tmp/`，会定期自动清理。
- 如果想在前台直接运行服务，也可以使用 `npm start`。
