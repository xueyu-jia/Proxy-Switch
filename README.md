# Proxy-Switch

一个本地 OpenAI-compatible LLM API 反向网关。下游客户端把 `base_url` 指向本工具的某个渠道端口后，可以在 WebUI 中为不同渠道独立切换供应商源。

## 快速开始

```bash
npm start
```

打开 WebUI：

```text
http://127.0.0.1:7090
```

如果没有 `config.json`，服务会以空配置启动。你可以在 WebUI 中创建 Provider 和 Channel，保存后会生成本地 `config.json`。

## 使用方式

1. 在 Providers 中创建源，只需要配置名称、OpenAI-compatible `Base URL` 和 `API Key`。
2. 在 Channels 中创建渠道，例如监听 `127.0.0.1:7001`，并选择当前源。
3. 将下游客户端的 `base_url` 改为渠道地址，例如：

```text
http://127.0.0.1:7001/v1
```

4. 下游客户端继续自己决定 `model` 和其他参数。

## 转发规则

- 默认透明转发请求路径、query、body 和大多数 header。
- 网关只替换上游 `base_url` 和 `Authorization: Bearer <provider.apiKey>`。
- 只支持 OpenAI-compatible API。
- 流式响应会直接透传。
- 模型映射是可选能力，按“渠道 + 源”组合配置。
- 模型映射只修改 JSON body 顶层 `model` 字段，其他参数不变。

## 模型映射

在 WebUI 的 Model Mapping 页面中选择渠道和源，按每行一条配置：

```text
gpt-4o = provider-specific-model
fast-model = vendor-fast-model
```

当请求进入该渠道且当前源为对应源时，如果请求体中的顶层 `model` 命中左侧名称，就会转成右侧名称再发给上游。

## 配置示例

参考 [config.example.json](./config.example.json)。
