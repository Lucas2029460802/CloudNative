# 云原生软件技术 Lab 3：场地预约系统可观测性实践

## 一、实验主题

在 Lab 2 部署到 Kubernetes 的场地预约系统上，使用 **Prometheus** 和 **Grafana** 采集、查询和展示系统运行数据。各小组需要让 Prometheus 采集到本组应用和 Kubernetes 工作负载的指标，在 Grafana 中制作 Dashboard，通过几组简单的观测实验收集证据，并在报告中解释看到的结果。

## 二、实验目标

完成本实验后，学生应能够：

1. 理解指标（Metrics）、日志（Logs）和追踪（Traces）在可观测性中的不同作用；
2. 在本地 Kubernetes 集群中部署 Prometheus 和 Grafana；
3. 理解 Prometheus 通过抓取（scrape）HTTP 指标端点获取数据的工作方式；
4. 让 Prometheus 采集本组业务 API 的指标，并确认抓取目标状态正常；
5. 使用 PromQL 查询请求速率、错误比例、响应时间和资源使用等常见指标；
6. 使用 kube-state-metrics 等组件提供的指标，观察 Lab 2 中 Deployment、StatefulSet、Job、CronJob、DaemonSet 的运行状态；
7. 在 Grafana 中制作反映本组系统运行状况的 Dashboard；
8. 通过负载、任务执行和故障模拟，用观测数据描述和解释系统行为。

## 三、组织方式与通用要求

- 以小组为单位完成，沿用 Lab 1、Lab 2 的项目仓库；
- 实验环境沿用 Lab 2 的本地 Kubernetes 集群，例如 Windows 上通过 Docker Driver 启动的 minikube，不需要使用云资源；
- 可以使用生成式 AI 辅助编写配置、PromQL 和排错，但小组成员必须能够解释、修改和验证最终提交的配置、查询语句和实验结论。

# 第一部分：Lab 3 实践要求

## 一、准备实验环境

### 1.1 确认 Lab 2 系统可运行

在开始前，应确认 Lab 2 的系统在集群中正常运行，并能完成查询场地、创建预约、冲突拒绝和取消预约等基本操作。Lab 3 中的所有观测对象都是本组 Lab 2 实际部署的组件和工作负载。

Lab 2 不强制使用 Redis 队列或独立 Worker。若本组 Lab 2 中有 Redis、Worker、消息组件或其他扩展组件，可以一并观测；若没有，也不需要为 Lab 3 新增。

### 1.2 集群资源

Prometheus、Grafana 及其附带组件会占用一定的 CPU 和内存。如果集群资源不足，Pod 可能长时间处于 `Pending` 状态或反复重启。各小组可根据自己的电脑配置调整 minikube 资源，例如创建集群时指定 CPU 和内存：

```powershell
minikube start --driver=docker --cpus=4 --memory=8192
```

注意：已有集群的 CPU 和内存通常需要删除并重建集群才能调整。重建前应确认 Lab 2 的 YAML 和镜像可以重新部署，并备份需要保留的数据。多节点集群（例如课堂实践中的三节点集群）中每个节点都会占用资源，资源紧张时可以改用单节点集群完成本实验，并在报告中说明。

### 1.3 安装 Helm

推荐使用 Helm 安装观测组件。Windows 上可以使用以下任一方式安装 Helm，具体以 Helm 官方安装文档为准：

```powershell
winget install Helm.Helm
# 或
choco install kubernetes-helm
# 或
scoop install helm
```

安装后执行：

```powershell
helm version
```

## 二、部署 Prometheus 和 Grafana

### 2.1 部署要求

推荐使用 Prometheus 社区维护的 Helm Chart **kube-prometheus-stack**。该 Chart 会一并安装 Prometheus Operator、Prometheus、Alertmanager、Grafana、kube-state-metrics 和 node-exporter，并为 Grafana 预先配置 Prometheus 数据源。

观测组件应部署在独立的命名空间中，推荐：

```text
monitoring
```

参考命令（Release 名称 `kps` 仅为示例，各组可自行命名）：

[注：PDF 中以下两个代码块的长行在页面右侧被截断，此处保留可见部分]

```powershell
helm install kps oci://ghcr.io/prometheus-community/charts/kube-prometheus-stack --namesp
```

也可以使用传统 Helm 仓库方式：

```powershell
helm repo add prometheus-community https://prometheus-community.github.io/helm-charts
helm repo update
helm install kps prometheus-community/kube-prometheus-stack --namespace monitoring --crea
```

安装后检查：

```powershell
helm list -n monitoring
kubectl get pods -n monitoring
kubectl get svc -n monitoring
```

说明：

- 镜像拉取可能较慢，请耐心等待所有 Pod 进入 `Running` 状态；
- 资源紧张时，可以通过 Helm values 关闭暂时不用的组件，例如 `--set alertmanager.enabled=false`，并在报告中说明；
- kube-prometheus-stack 自带的 node-exporter 是一个 DaemonSet，默认使用节点的 9100 端口。如果本组 Lab 2 的 DaemonSet 也是使用主机网络或 9100 主机端口的 node-exporter，两者可能冲突导致 Pod 无法启动。遇到这种情况，可以停用其中一个，并在报告中说明处理方式；
- 也可以使用其他安装方式部署 Prometheus 和 Grafana，并保证能完成本实验的全部必做任务。

### 2.2 访问 Prometheus 和 Grafana

不要求为观测组件配置对集群外的正式访问入口。本地实验可以使用端口转发：

```powershell
# Service 名称以 kubectl get svc -n monitoring 的实际输出为准
kubectl port-forward -n monitoring svc/<Prometheus 的 Service 名称> 9090:9090
kubectl port-forward -n monitoring svc/kps-grafana 3000:80
```

然后在浏览器中访问 `http://localhost:9090`（Prometheus）和 `http://localhost:3000`（Grafana）。

Grafana 管理员账号默认为 `admin`。若安装时未指定密码，Chart 会生成随机密码并保存在名为 `<Release 名称>-grafana` 的 Secret 中。可在 PowerShell 中查看：

[注：PDF 中第一行在页面右侧被截断，此处保留可见部分]

```powershell
$grafanaPw = kubectl get secret -n monitoring kps-grafana -o jsonpath="{.data.admin-passw
[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($grafanaPw))
```

该密码只用于本地登录，不得写入 README、报告或截图。

### 2.3 验证要求

至少确认：

1. 观测组件的 Pod 均正常运行；
2. Prometheus 页面的 **Status → Targets**（不同版本菜单位置可能略有差异）中可以看到抓取目标，且主要目标状态为 `UP`；
3. Grafana 能登录，并能通过 Prometheus 数据源查询到数据；
4. 能在 Prometheus 或 Grafana 中查询到本组命名空间（例如 `venue-booking`）下 Pod 的 CPU、内存或运行状态等指标。

## 三、接入业务 API 指标

### 3.1 暴露指标端点

为本组业务 API 暴露一个 Prometheus 格式的指标端点，例如 `/metrics`。

本任务不要求手写大量指标代码。应优先使用所选后端框架的现成方案或 Prometheus 官方及社区客户端库，例如：

- Spring Boot：Actuator 与 Micrometer Prometheus Registry；
- Python FastAPI 或 Flask：Prometheus 客户端库或社区中间件；
- Node.js：`prom-client` 或框架对应的中间件；
- Go：`prometheus/client_golang`；
- 其他框架：参考 Prometheus 官方客户端库列表或框架文档。

API 指标至少应能反映：

1. HTTP 请求数量，并能区分请求路径或接口、HTTP 方法和状态码中的至少两项；
2. HTTP 请求处理耗时，可以是直方图（Histogram）、摘要（Summary）或总耗时与请求数。

指标端点通常不需要对集群外暴露。应注意不要在指标标签中放入预约人姓名、完整请求参数等敏感信息或高基数数据。

### 3.2 让 Prometheus 抓取业务指标

使用 kube-prometheus-stack 时，推荐通过 **ServiceMonitor** 或 **PodMonitor** 声明抓取目标。各组可自行决定使用哪一种，并在报告中说明理由。

需要注意：

- kube-prometheus-stack 默认只选择带有 `release: <Release 名称>` 标签的 ServiceMonitor 和 PodMonitor。可以为本组资源加上该标签，也可以通过 Helm values 修改选择规则；
- ServiceMonitor 依赖 Service 和命名端口，PodMonitor 直接按 Pod 标签选择目标；
- 若 API 有多个副本，应确认每个副本都是一个独立的抓取目标。

验证要求：

1. Prometheus Targets 页面中出现本组 API 的抓取目标，且状态为 `UP`；
2. 抓取目标数量与 API 副本数一致，或在报告中解释不一致的原因；
3. 能在 Prometheus 中查询到本组 API 的请求数和耗时指标。

### 3.3 业务语义指标

有余力的小组可以增加少量与场地预约业务相关的自定义指标，例如：

- 成功创建的预约总数；
- 预约冲突（409）总数；
- 取消预约总数；
- 报告任务成功或失败次数。

## 四、制作 Grafana Dashboard

在 Grafana 中为本组系统制作一个 Dashboard。kube-prometheus-stack 自带的 Dashboard 可以参考和使用，但本组 Dashboard 应自行创建，并反映本组系统的实际组件。

Dashboard 至少包含以下 6 类面板，具体图表类型和查询方式由各组决定：

| 类别 | 面板内容 | 数据来源提示 |
| --- | --- | --- |
| 请求量 | API 请求速率，最好能按接口、状态码或 Pod 区分 | 业务 API 指标 |
| 错误 | 4xx 或 5xx 请求速率、比例，能看出预约冲突或服务端错误 | 业务 API 指标 |
| 响应时间 | API 响应时间，有直方图时给出 P95，否则给出平均耗时 | 业务 API 指标 |
| 资源使用 | 本组命名空间各 Pod 的 CPU 和内存使用 | 容器指标（cAdvisor） |
| 工作负载状态 | Deployment、StatefulSet 的期望副本与可用副本，Pod 重启次数 | kube-state-metrics |
| 后台任务 | Lab 2 中 Job、CronJob 的成功与失败情况，以及 DaemonSet 期望数与就绪数 | kube-state-metrics |

要求：

1. 每个面板应使用本组实际可查询到的指标，PromQL 应写在报告中；
2. 指标名称以本组框架和 Prometheus 中实际可查询到的名称为准，不要求与其他小组相同；
3. Dashboard 应能按时间范围查看实验过程，便于截图对比实验前后的变化。

## 五、观测实验

完成以下三组实验。每组实验都应记录实验目的、操作步骤、开始和结束时间、Dashboard 或 PromQL 查询截图，以及对结果的解释。

说明：Prometheus 按固定间隔抓取数据，`rate()` 等函数需要一段时间窗口内的多个样本。建议每次负载或故障持续数分钟，并在报告中说明使用的时间窗口。

### 5.1 实验 A：正常业务负载观测

编写一个简单的负载脚本，在数分钟内持续访问本组 API。请求中应包含：

- 查询场地或预约列表等读请求；
- 创建预约的写请求；
- 一部分必然发生时间冲突的预约请求。

脚本可以使用 PowerShell、Python、curl 或其他工具编写，不要求使用专业压测工具。

观察并说明：

1. 请求速率随负载的变化；
2. 不同状态码的分布，特别是预约冲突请求在指标中如何体现；
3. 响应时间的变化；
4. 多副本 API 的请求是否分布到多个 Pod，以及 CPU、内存是否随负载变化。

提示：`kubectl port-forward svc/...` 通常只把连接转发到一个 Pod，不能用来观察 Service 的负载分发。若要观察多副本分流，可从集群内的临时 Pod 发起请求，或使用 `minikube service`、`minikube tunnel` 等方式访问 Service，并结合 Lab 2 的经验说明结果。

### 5.2 实验 B：Kubernetes 工作负载观测

利用 Prometheus 中的 kube-state-metrics 指标，观察 Lab 2 中已有的工作负载：

1. Deployment 和 StatefulSet 的期望副本数与可用副本数；
2. 手动触发一次 Lab 2 的 Job，观察其开始、成功或失败；
3. 等待 CronJob 至少调度一次，观察调度时间和生成 Job 的结果；
4. DaemonSet 的期望 Pod 数和就绪 Pod 数，并与集群节点数对照。

报告中应说明从指标中看到的状态与 `kubectl get` 输出是否一致。若本组 Lab 2 未部署其中某类工作负载，在报告中说明即可，不需要为 Lab 3 补做。

### 5.3 实验 C：故障或变化观测

从以下场景中至少选择**一个**完成，也可以自行设计等价场景：

| 场景 | 参考操作 | 建议关注的观测数据 |
| --- | --- | --- |
| API Pod 被删除 | 负载运行期间删除一个 API Pod | 可用副本数变化、各 Pod 请求分布、错误是否出现 |
| 依赖服务不可用 | 负载运行期间将数据库 StatefulSet 缩容到 0，一段时间后恢复 | 5xx 错误、响应时间、恢复时间 |
| 扩缩容 | 负载运行期间调整 API 副本数 | 抓取目标数、各 Pod 请求分布和资源使用 |
| 错误版本发布 | 将 API 更新为错误镜像或无法通过健康检查的配置，再回滚 | 可用副本数、Pod 重启次数、滚动更新过程 |
| 资源不足 | 为 API 设置过低的内存或 CPU 限制 | Pod 重启次数、CPU 使用变化、响应时间 |
| 后台任务失败 | 让 Job 读取错误配置或返回非零退出码 | Job 失败次数、重试情况 |

要求：

1. 实验前记录系统正常状态下的关键指标；
2. 记录故障或变化发生的时间、观测到异常的时间和恢复时间；
3. 至少用两个 Dashboard 面板或 PromQL 查询结果说明现象；
4. 可以使用 `kubectl get`、`kubectl describe`、`kubectl get events`、`kubectl logs` 作为辅助证据，但结论应主要基于 Prometheus 和 Grafana 中的数据；
5. 解释现象产生的原因，以及系统如何恢复或需要如何人工恢复；
6. 实验结束后确认系统恢复到正常状态。

不要在非本组实验集群上进行故障实验。

# 第二部分：Lab 3 实验报告要求

每组提交一份报告，以及源码或仓库链接。报告必须以本组实际配置和实际实验结果为依据。截图、PromQL、命令输出和时间点应能相互对应，截图中应能看出时间范围和查询条件。

报告内容包括：

## 1. 实验环境介绍

介绍 Kubernetes 环境、版本、节点数量和资源配置，以及 Helm、kube-prometheus-stack Chart 版本或其他观测组件的版本。可提供 `kubectl get nodes`、`helm list -n monitoring`、`kubectl get pods -n monitoring` 等证据。

## 2. 可观测性架构

（1）一张架构图，标出本组系统组件、指标端点、ServiceMonitor 或 PodMonitor、Prometheus、Grafana 以及 kube-state-metrics 等组件之间的数据流向。

（2）说明观测组件的安装方式、命名空间、访问方式，以及为适配本地环境所做的配置调整。

## 3. 指标接入与采集

（1）说明业务 API 使用的指标库或框架插件、指标端点路径，以及为接入指标修改的代码或配置。

（2）使用表格列出本组在 Dashboard 和实验中用到的主要指标：

| 指标名称 | 来源组件 | 类型 | 主要标签 | 含义 |
| --- | --- | --- | --- | --- |
| | | | | |

（3）提供 Prometheus Targets 页面截图，说明本组 API 抓取目标的数量和状态，以及使用 ServiceMonitor 还是 PodMonitor 的理由。

## 4. Grafana Dashboard 说明

提供 Dashboard 整体截图，并使用表格说明每个面板：

| 面板名称 | PromQL | 含义 | 本组观察到的结果 |
| --- | --- | --- | --- |
| | | | |

重点说明：

- 请求速率、错误比例和响应时间分别使用了什么计算方式；
- `rate()` 等函数使用的时间窗口为什么这样选择；
- 资源使用和工作负载状态面板如何对应 Lab 2 的资源设计。

## 5. 观测实验与结果分析

分别报告实验 A、B、C。每个实验至少包括：

- 实验目的和操作步骤，负载脚本或关键命令；
- 实验时间范围；
- 关键 Dashboard 或 PromQL 截图；
- 对数据的解释：看到了什么，为什么会这样，与预期是否一致。

实验 C 还应给出简单的时间线，例如“故障注入时间、指标出现异常时间、恢复操作时间、指标恢复正常时间”。

## 6. 总结与反思

简要回答：

- 本组 Dashboard 能帮助回答哪些“系统运行得怎么样”的问题，还有哪些问题回答不了；
- 仅靠指标难以定位的问题，还需要日志或追踪提供哪些信息；
- 一个本组认为最有用的面板或查询，以及原因。

## 7. 小组分工与问题解决

说明每名成员负责的内容和对应的提交记录。记录实验中遇到的主要问题、原因和解决过程。

# 第三部分：提交内容与命名

## 一、提交形式

每组提交一个压缩包或 Git 仓库地址。压缩包命名为：

```text
venue-booking-lab3-group-<组号>.zip
```

Git 仓库中应为本阶段最终提交建立标签：

```bash
git tag lab3
```

提交内容至少包括：

[注：PDF 中该代码块右侧第一行被截断，此处保留可见部分]

```text
Lab 2 完整源代码和部署配置，以及本次修改
deploy/k8s/                     更新后的 Kubernetes YAML，含指标端口和 ServiceMonitor 或
observability/                  观测组件的 Helm values 或其他安装配置（如有自定义）
observability/dashboards/       Grafana Dashboard 导出的 JSON 文件
observability/rules/            PrometheusRule 等告警规则（完成选做时提交）
scripts/load-test.*             实验 A 使用的负载脚本
README.md                       观测组件安装、访问、Dashboard 导入和实验复现步骤
docs/lab3-report.pdf            Lab 3 实验报告
```

目录名称可以根据本组仓库结构调整，但需要在 README 中说明。

## 二、提交时间

报告提交截止时间：**2026年12月20日**

提交至elearning

# 参考资料

以下为官方文档链接。安装命令和配置项以实验时官方文档的最新说明为准。

- minikube 官方文档：https://minikube.sigs.k8s.io/docs/
- minikube 插件（Addons）说明：https://minikube.sigs.k8s.io/docs/handbook/addons/
- Helm 安装文档：https://helm.sh/docs/intro/install/
- kube-prometheus-stack Chart 说明：https://github.com/prometheus-community/helm-charts/blob/main/charts/kube-prometheus-stack/README.md
- Prometheus Operator 中 ServiceMonitor 与 PodMonitor 的使用：https://prometheus-operator.dev/docs/developer/getting-started/
- Prometheus 官方文档：https://prometheus.io/docs/introduction/overview/
- Prometheus 客户端库列表：https://prometheus.io/docs/instrumenting/clientlibs/
- PromQL 基础：https://prometheus.io/docs/prometheus/latest/querying/basics/
- PromQL 函数（含 `rate()`、`histogram_quantile()`）：https://prometheus.io/docs/prometheus/latest/querying/functions/
- Prometheus 告警规则：https://prometheus.io/docs/prometheus/latest/configuration/alerting_rules/
- kube-state-metrics 指标说明：https://github.com/kubernetes/kube-state-metrics/tree/main/docs
- Grafana Dashboard 文档：https://grafana.com/docs/grafana/latest/dashboards/
- Grafana Helm Chart 管理员账号说明：https://github.com/grafana-community/helm-charts/blob/main/charts/grafana/README.md
