# ZTE ZXHN G7715V5 实体机持久化实现记录与已知问题

**2026-12-12，已在一台中国移动版 G7715V5 上完成实体机 NAND 持久化：原厂 U-Boot 直接引导自制 FIT，SquashFS 根与 UBIFS overlay 落在原 `kernel2` 范围内，断电冷启动后测试标记仍保留。** 本页记录从 RAM 验证、半持久化到真正持久化的实现过程，以及刷后发现的问题，不再将持久化描述为待执行方案。

> [!WARNING]
> **存储持久化已完成，但无线功能存在阻断问题，尚不能作为全功能稳定固件使用。**
> 无线客户端连接、打开无线编辑页均被报告可触发重启；TTL 已捕获 `ath12k_dp_tx_completion_handler` 路径的 kernel panic。该问题尚未修复，不能把 AP 已启用或 WOE 显示 `ready` 当作无线可用。详见[存在的问题](#五存在的问题与尚未验证的功能)。

本次持久化使用的是基于上游源码修改的**本地 R2 版本**。本页只提交实现记录与问题说明，不同时合入 DTS、内核配置、image profile 或升级脚本改动；上游默认 `zte_g7715v5` profile 仍为所有分区只读、仅生成 initramfs 的 RAM-only 形态。不能直接用未修改的上游镜像复现下述持久化布局。

## 一、设备与测试基线

| 项目 | 本次测试值 |
| :--- | :--- |
| 机型 | 中国移动版 ZTE ZXHN G7715V5，`vid=115` |
| SoC / RAM | ZX279133，双核 Cortex-A53，512 MiB DDR，`[0x80000000,0xa0000000)` |
| NAND | HeYangTek SPI NAND，256 MiB；擦除块 `0x20000`、页 `0x800`、OOB 256 B |
| 原厂软件 | `V3.0.6P2N4` |
| 原厂 U-Boot | `2021.01 (Oct 30 2024 - 16:40:38 +0800)`，厂商版本 `V3.0.6P1N1` |
| 原厂启动链 | `133s` 安全封装，TTL 显示 `CBC decrypt OK` / `verify OK` |
| 自制固件基线 | `2180cdb82c28ff2ef2654cc4e7cfa3886fae2000`，ZWRT `r0-2180cdb`，Linux `7.3.8` |
| 有线拓扑 | ZX279201 伴随桥连接外部 2.5G 口，另有 3×1G 直连口 |
| 无线 | QCN9224 系列，`ath12k` 识别为 `qcn9274 hw2.0` |

以下分区、坏块、版本与成功记录只针对这一台设备及上述构建。其他批次/运营商需重新核对，不能套用 MTD 编号、坏块位置或镜像长度。

## 二、从 RAM 启动到自动引导

### 2.1 先取得原厂信息与备份

通过原厂系统只读采集分区、槽头、环境与版本信息，保存全部 11 个真实物理分区的主数据备份，逐份核对长度、设备端与电脑端 SHA-256。`whole flash`、`rootfs1/2` 等重叠别名不重复计作额外物理空间。

这些是经驱动 ECC 处理的 MTD 主数据，不含完整 OOB，不等于可直接用于编程器的裸片恢复镜像。身份、光/无线校准、SN、MAC、LOID 和密码相关内容仅本地保存，不附在公开 PR 中。

### 2.2 原厂 U-Boot 可打断，裸 FIT 可以 RAM 引导

TTL 使用已核实的 TX/RX/GND，3.3V 逻辑、115200 8N1、无流控，不接 VCC。本机 `bootdelay=1`，上电时连续回车可停在 `=>`。倒计时末尾显示 `0` 并不代表没有打断窗口。

先记录 `version`、`bdinfo`、`printenv`、`help bootm`、`help mtd` 和 `mtd list`。电脑以 `192.168.1.100` 为测试地址提供 TFTP，FIT 下载至 `0x88000000`，使用 `config-1`：

```text
tftpboot 0x88000000 <本次只读RAM镜像文件名>
bootm 0x88000000#config-1
```

上述是已执行过程的命令形态，不是无需核对即可照抄的刷机脚本。先核对电脑端摘要、下载字节数、RAM 内 CRC 与内存范围，再进行启动；初次 RAM 验证没有保存环境或改写分区。

本次只读 RAM 样本为 `zwrt-zte-zx279133-zte_g7715v5-initramfs.itb`：

- 长度 `20950212` B，即 `0x013facc4`；整文件 CRC32 `04bbc556`。
- SHA-256：`5933c435839099e856887f3f1e840ce4c0d8b1a2607945e9c785c5738b2387e1`。
- FIT 默认配置为 `config-1`；原厂使用的 `conf@133` / `conf@133wifi` 不是这份镜像的配置名。

实机完成 FIT hash 校验、内核解压、initrd/DTB 搬移和 `Starting kernel ...`，进入 Linux 与管理界面。**这一步证实本机原厂 `bootm` 接受无厂商外层签名的自制 FIT。**

内核 load/entry 为 `0x80200000`；本次样本按 ARM64 `image_size` 需预留至 `0x81360000`，FIT 源区为 `[0x88000000,0x893facc4)`。仍需现场核对活动 U-Boot、栈、堆、控制 FDT 与 LMB；本机曾读到 `relocaddr=0x9f687000`。RAM 装载宜使用 `initrd_high=0x8f800000` 限制搬移上限，并以实际输出为准，不能把上限当固定落点或 CMA 分配成功的保证。

### 2.3 将 initramfs 写入 kernel2：先实现半持久化

原 `kernel2` 为 `[0x04700000,0x07700000)`，48 MiB。Linux OOB 只读定位与 U-Boot `mtd bad kernel2` 均记录三个坏块：

| 相对 kernel2 偏移 | 绝对地址 |
| :--- | :--- |
| `0x01e40000` | `0x06540000` |
| `0x024e0000` | `0x06be0000` |
| `0x02b00000` | `0x07200000` |

当次镜像位于首坏块前，按擦除块核对目标范围后，通过 U-Boot `mtd erase/write` 写入该槽开头；回读数据的 CRC32 与电脑端一致，再通过 `mtd read` + `bootm` 成功进入 initramfs。

回读曾放到 `0x89000000`，与约20 MiB的 `0x88000000` 源缓冲重叠，导致比较失效；之后以回读缓冲的独立 CRC 确认写入。**回读缓冲必须按完整长度排除重叠，不能只比较两个起始地址不同。** `mtd write` 当次按页取整到 `0x013fb000`，不应将页对齐与擦除块对齐混为一谈。

### 2.4 绕开 zxboot 选槽，完成自动引导

写入裸 FIT 后，本机原厂 `zxboot` 在 kernel2 找不到厂商 `version header`，判其无效并回退 kernel1。因此，“镜像已经写入 kernel2”并不等于它会被原厂自动选中。

先临时设置并运行直接引导命令，成功后才保存环境，再完成不按键的断电冷启动复核。本机固化的 `bootcmd` 为：

```text
mtd read kernel2 0x88000000 0x0 0x13facc4; bootm 0x88000000
```

FIT 仅有 `config-1`，本机也实测了不带配置后缀时的自动选择。原厂 SPL/U-Boot/EL3 代码与 kernel1 没有替换。

此时实现的是**initramfs 半持久化自动引导**：开机不再依赖 TFTP，但根仍在 RAM，配置、装包与 SSH 密钥不能因此跨重启保存。

本机 `saveenv` 实际擦除 `[0x280000,0x300000)` 四个128 KiB块，环境主数据在 `0x280000`，位于 `u-boot` 分区内。保存环境本身就是闪存写入，不能说“保留原厂引导代码”就等于完全不写该分区。原厂 `zxboot` 启动日志也出现自动保存环境，不能承诺其启动过程绝无写入。

## 三、R2 真持久化适配与编译

### 3.1 外部 bootargs 路线为什么没有采用

测试基线内核为：

```text
CONFIG_CMDLINE="earlycon console=ttyAMA0,115200n8 rootfstype=squashfs ro rootwait"
CONFIG_CMDLINE_FORCE=y
# CONFIG_MTD_CMDLINE_PARTS is not set
```

在 U-Boot 设置测试标记后启动，标记未进入 `/proc/cmdline`，与 `CMDLINE_FORCE=y` 一致。仅给 FIT 配置节点增加 `bootargs`、修改环境 `root=` 或 U-Boot `mtdparts`，不能解决这份内核的根挂载与 Linux 分区问题。只生成裸 FIT + SquashFS 的普通 sysupgrade tar 也不等于完成了持久化适配。

### 3.2 只使用原 kernel2 的 48 MiB

本地 R2 将原 kernel2 拆为以下两个分区，全部边界按 `0x20000` 对齐：

| 分区 | 物理起点 | 大小 | 属性 |
| :--- | :--- | :--- | :--- |
| `kernel1` | `0x01700000` | 48 MiB | 原厂内容保留，只读 |
| `kernel` | `0x04700000` | 16 MiB | 可写，存放无 initrd 的裸 FIT |
| `ubi` | `0x05700000` | 32 MiB | 可写，存放 UBI 根与 overlay |

其余 `u-boot`、`others`、`parameter tags`、`wlan`、`usercfg`、`middle`、`osgi1`、`osgi2`、`plugin_data` 的偏移、大小和只读属性均保留，总分区数由11变为12。只有 `kernel` / `ubi` 允许写入，不导出可写整片 master。

三个已知坏块均在 UBI 范围内；16 MiB kernel 区当次无坏块。UBI 按坏 PEB 管理空间，不采用把裸 SquashFS/JFFS2 强行放在未按擦除块对齐偏移上的方案，也不回收原厂插件分区来扩大容量。

### 3.3 四处适配必须一致

| 本地修改文件 | 已完成的改动 |
| :--- | :--- |
| `target/linux/zte/files/arch/arm64/boot/dts/zte/zx279133-zte-g7715v5.dts` | 增加 `g7715v5-kernel2-16m-ubi32-v1` 布局标记，仅拆分原 kernel2 为可写 kernel/ubi |
| `target/linux/zte/image/boards/community/zte_g7715v5.mk` | 使用 NAND/UBI 打包基类；kernel 上限16 MiB；专用 tar 板名 `zte_g7715v5_k2ubi16_v1` |
| `target/linux/zte/zx279133/config-7.3` | 编入明确的 UBI 根参数，保留 `CMDLINE_FORCE=y` |
| `target/linux/zte/base-files/lib/upgrade/platform.sh` | 在通用 kernel1 分支之前增加 G7715V5 路径，核对布局标记、偏移、容量、擦除块与写保护，再调用标准 NAND helper |

持久化内核命令行为：

```text
earlycon console=ttyAMA0,115200n8 ubi.mtd=ubi ubi.block=0,rootfs root=/dev/ubiblock0_0 rootfstype=squashfs ro rootwait
```

保留 FORCE 是为防止原环境中旧的 `root=/dev/mtdblock12` 覆盖新根参数；这份配置不能直接应用到其他 ZX279133 机型。升级路径必须先识别本布局，否则保留的只读 `kernel1` 标签会使原通用分支拒绝或选错路径。新包使用专用目录/CONTROL 板名，拒绝旧 RAM-only 实验包，不解除 kernel1 写保护。

### 3.4 编译与离线验证

在已有 Linux 构建容器中应用上述本地改动，保留测试基线与选包，执行 `make defconfig`、`make -j6 V=s`，编译成功。无线仍使用该基线的 `ath12k`、QCN9274固件、`wpad` 与只读校准读取脚本，没有把 AP 启用当作驱动验收完成。

产物角色分开：

- **installer initramfs FIT**：首次迁移进入新可写布局的 RAM 系统。
- **持久化 kernel FIT**：kernel + DTB，无 initrd，最终由原厂 U-Boot 直接引导。
- **root.squashfs**：只读根基底。
- **rootfs.ubi**：卷0 `rootfs`（SquashFS）与卷1 `rootfs_data`（UBIFS overlay，autoresize）。
- **sysupgrade tar + metadata**：为后续匹配布局的升级提供内核与根载荷，不是原厂网页升级包。

离线检查覆盖 FIT CRC32/SHA1、DT 12分区/仅两分区可写、根参数、tar 板名与载荷一致性、UBI EC/VID/卷表 CRC，以及恢复的 UBI rootfs 与 SquashFS 字节一致性。升级保护的7项本地模拟测试通过。**这些检查不代替后续实机 sysupgrade 与回退测试。**

## 四、实体机首次安装与持久化验证结果

### 4.1 先运行匹配新布局的 installer

原 RAM-only 系统没有可写 kernel/ubi，不能直接用 `sysupgrade -F` 跳过布局迁移。先经 TTL/TFTP 启动本地 R2 installer，再核对实际 `/proc/mtd`、DT 布局标记、MTD offset/size/flags 与工具。原厂 `ft_board_setup` 可能 fixup DT，必须核对运行态，不能只看离线 DTB。

installer 的 RAM 根不意味着只读：它暴露可写分区，固定根参数还会触发 UBI attach。不能把这种安装镜像与原先11分区全部只读的诊断镜像混用，也不能承诺启动安装器绝无闪存副作用。

### 4.2 在 installer 内完成 kernel 与 UBI 写入

本机确认 Linux `mtd7=kernel`、`mtd8=ubi` 后，将已核对大小和 SHA-256 的两份载荷放入 RAM。以下为**本机已执行的历史命令摘要**，不是其他设备可直接照抄的编号：

```text
flash_erase /dev/mtd7 0 0
nandwrite -p /dev/mtd7 /tmp/kernel.itb
ubiformat /dev/mtd8 -f /tmp/rootfs.ubi
sync
```

`nandwrite -p` 补齐的是 NAND 页，不是擦除块。UBI 采用了解最小 I/O、VID/EC 头与坏 PEB 的 `ubiformat`，没有用 `dd` 或把 kernel+UBI 当作普通连续文件直接覆盖整个 kernel2。不同 NAND 工具的选项、ECC 和跳坏块语义不能互换。

| 本次实际写入的载荷 | 字节数 | SHA-256 |
| :--- | ---: | :--- |
| kernel FIT | `7535472` | `aea16025e5709b5e0484edb7051156cd2b8e3957610429da960bb51399088b37` |
| rootfs UBI | `17039360` | `caa8ebb5b84bdbc548899011a32b21c757c2c45430c8a52eb99277aa712cf2a9` |

UBI 几何为 PEB=131072 B、最小I/O=2048 B、VID偏移2048 B、数据偏移4096 B、LEB=126976 B。本机的3个坏PEB由 UBI/NAND 工具管理。上述文件长度和摘要只识别这一次构建，本页不托管二进制或校准资料。

### 4.3 沿用已保存的直接引导环境

首次 R2 安装没有再次修改 bootcmd 或 saveenv。原命令从 kernel2 起点读约20 MiB，新持久化 FIT 位于同一起点、只有约7.19 MiB，读取长度足够；`bootm` 按 FIT 头解释载荷，多读的 UBI 字节不属于 FIT。

这解释了为什么原厂 U-Boot 仍称目标为 `kernel2`，而新 Linux 将同一区间拆成 `kernel` / `ubi`；两份分区视图不是自动同步的。未来若调整引导长度，应重新核对，不把旧 initramfs 字节数当作所有新 FIT 的固定长度。

### 4.4 已完成的实机持久化闭环

完成首次写入后，正常重启进入持久化 OpenWrt，再创建测试标记并进行断电冷启动；本机操作记录确认标记仍保留。刷后独立只读检查也确认新根参数、12分区、UBI卷与实际挂载：

```text
/dev/root /rom squashfs ro,...
/dev/ubi0_1 /overlay ubifs rw,...
overlayfs:/overlay / overlay rw,...
```

因此，**已经实现独立 NAND 启动和配置持久化，不再是仅把 initramfs 放进 NAND 的半持久化。** SSH 主机密钥等文件已存放在 overlay 上。该结论来自已执行过程及刷后结果，不是仅凭编译成功或存在 sysupgrade 文件得出。

本机 UBI 报告253个好PEB、3个坏PEB、0个损坏PEB；MTD不可纠正ECC错误计数为0。`rootfs_data` 分配84个LEB，扣除UBIFS开销后 `df` 显示 overlay 总量约7.5 MiB、可用约7 MiB。32 MiB UBI 不能全部当作可装软件容量。

## 五、存在的问题与尚未验证的功能

### 5.1 无线收发导致 kernel panic：当前主要阻断

无线客户端连接、打开无线编辑页均被报告可触发重启。TTL 多次捕获：

```text
pc : ath12k_dp_tx_completion_handler+0x450/0xebc [ath12k]
Call trace:
 ath12k_dp_tx_completion_handler
 ath12k_dp_service_srng
 ath12k_pci_hif_resume
 __napi_poll
 net_rx_action
 ...
Kernel panic - not syncing: Oops: Fatal exception in interrupt
Rebooting in 3 seconds..
```

这是内核崩溃后的整机重启，不是正常无线 reload。设备上的 `ath12k`、`mac80211`、`cfg80211`、`compat` 模块均与本次包内文件摘要一致；构建模块与包内剥离模块的 `.text` 也一致。反汇编对应 TX 完成内联路径中访问 `skb_cb->vif` / link 的非法指针，**尚未确定元数据损坏来源**。

需要继续排查 TX 完成队列归属、skb 控制区/生命周期、WOE 与普通发送路径交界。不能据这段栈就认定 WOE 是唯一根因，也不能把关闭加速或简单判空当作已验证修复。`memory type 10 not supported`、`failed to parse tlv -22`、debugfs重复等可见警告也不能替代该 panic 的具体定位。

双频 AP 曾分别以2.4GHz/20MHz和5GHz/160MHz启用，WOE也有 `ready` 状态，但客户端接入会重启，故无线功能验收不通过。后续必须验证接入、双向流量、断连重连与长期稳定，不能只检查AP存在；不要通过关闭panic/看门狗掩盖异常或反复制造相同崩溃。

### 5.2 其他功能的检查边界

| 项目 | 已观察结果 | 尚未完成 |
| :--- | :--- | :--- |
| LAN2 | 1000 Mbps Full，自协商及SSH管理链路可用 | 全负载/长期吞吐 |
| LAN1 | 伴随芯片内部固定10 Gbps链路为up | 外部2.5G口实际协商与吞吐；内部速率不能替代外部实测 |
| LAN3/4 | 设备接口存在，检查时无carrier | 逐口插线及收发 |
| PON | 状态和DDM可读，检查时LOS=1、XGPON O1 | OLT注册、认证与业务收发；无光状态不能直接判驱动损坏 |
| WAN / Internet | 检查时未建立WAN或默认路由 | IPv4/IPv6互联网、NAT及加速流量 |
| 内存/温度 | 采样时可用内存约104 MiB、CMA总96 MiB，SoC约55°C，无OOM | 长时间无线/网络负载下的内存与稳定性 |
| sysupgrade | 本地布局检查和离线保护测试已通过 | 再次升级、保留配置升级及相应回退 |

### 5.3 回退与上游合入状态

原厂 kernel1、身份和校准分区仍保留，但首次R2写入已替换kernel2中的旧initramfs。将bootcmd设成旧字符串并不能恢复已被替换的内容；回到半持久化需要重新装载/恢复原RAM镜像，返回原厂则依赖可用TTL、原厂槽及可恢复环境。没有含OOB的完整裸片恢复能力，不能承诺“断电即可100%无损回原厂”。

**实体机持久化过程已完成；当前未完成的是无线稳定性、完整功能与后续升级/回退验收。** 本次文档PR记录这两个事实，不将无线问题混同为持久化未实现，也不因为存储成功就开放上游正式刷机流程。上游仍保留默认RAM-only保护，本地适配代码和无线修复需分别审查。

原厂备份、源码构建配置、固件、完整日志和身份/校准数据均本地保存；公开记录仅包含必要的脱敏结果。后续代码适配与驱动修复遵守[新机型与 PR 规范](new-device-and-pr-guide.md)。
