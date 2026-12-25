# Skyworth SK-D840L（中国电信）TTL / 原厂 telnet 刷机教程【已实机验证 2026-12】

- **适用机型**：Skyworth SK-D840L（中国电信，`U-Boot 打印 vid=5 / TDY0A`，`V1.0`，`wifi=nowifi`）— **已在本机完整实机验证（2026-12-21）**
- **Target Profile**：`skyworth_sk-d840l`
- **硬件规格**：`ZX279133`（双核 A53 @1GHz）、512 MiB DDR3、256 MiB SPI-NAND（Winbond `W25N02KV`，`ef aa 22`，128 KiB 擦除块 / 2 KiB 页）、10G XG-PON/10G-EPON（BOSA 光模块实测 `UX3361`，校准表 `UX3361.ini`）+ 1× 2.5G（`RTL8221B-VB-CG` @ MDIO1 PHY5）+ 3× 1G（内部 GE PHY @ MDIO0）+ 双 USB，**无 Wi-Fi**
- **引导**：`U-Boot 2021.01-svn297738 (May 29 2024)`，`nand-ubi` 布局 —— `22 MiB kernel @ 0x00200000` + `224 MiB ubi @ 0x02000000`，裸 FIT `config-1`

> [!CAUTION]
> **实机踩坑必读（与早期“进 U-Boot 命令行改 env”的设想完全不同）**
> 1. **TTL 按任意键进不去 U-Boot 命令行**：原厂 U-Boot 会先进入 `SAFE BOOT PASSWORD NOTICE → Input safe menu password :`（密码未知；连错 5 次自动正常启动）。因此 `setenv/saveenv` 这条路走不通，**改 U-Boot env 要在原厂 Linux（telnet 23）里直接写 `/dev/mtd1` 的 env 区**（见第 2 步）。
> 2. **原厂 U-Boot 的命令解析器不支持 `&&`**，`bootcmd` 里只能用 `;` 串联；`tftpboot` 语法为 `tftpboot [loadAddress] [[hostIPaddr:]bootfilename]`。
> 3. **`linux,ubi` 自动 attach 会破坏原厂数据**：ZWRT 内核的 DTS 给 `ubi` 分区（`0x02000000` 起 224 MiB，内存版为 `mtd5`）写了 `compatible = "linux,ubi"`，内核启动约 3s 时会自动 `ubiattach` 这块区域。原厂在该区域里只有最后 96 MiB 的 `apps` 是 UBI（卷名 `plugin_ubifs`），前面的 `rootfs0`（46 MiB，裸 squashfs `hsqs`）等并不是 UBI —— attach 会把这些无法识别的 PEB 当成“空闲 PEB”重写（写入 `UBI#` EC 头并把数据擦成 `FF`），**原厂 rootfs0 直接被毁**，之后原厂 kernel 挂载根时 `VFS: Unable to mount root fs` panic → 2 秒重启循环。**所以进内存版之前必须完成完整闪存备份（整片 mtd0，至少 rootfs0/rootfs1/framework/apps），进过内存版后不要再指望直接回原厂；回原厂只能把备份写回闪存。**（实测把备份的 46 MiB rootfs0 用 `flash_erase+nandwrite` 写回 `mtd5@0` 后，原厂系统又能正常启动并 telnet。）
> 4. **ZWRT 下 `u-boot` 分区是只读的**（`/sys/class/mtd/mtd0/flags=0x0`），`fw_setenv` 写不了 env，必须在原厂系统里写，或者按上面办法刷一次带可写 DTS 的 initramfs。
> 5. `sysupgrade` 会自动在现有 UBI 上创建 `rootfs` + `rootfs_data` 卷，**不需要**（也不要）事先手动 `ubiformat`；原厂残留卷 `plugin_ubifs` 会保留但无害（实测占 724 LEB，剩余 955 LEB 给 `rootfs_data`，约 115.6 MiB overlay）。想腾空间可在刷完后 `ubirmvol /dev/ubi0 -N plugin_ubifs`。

---

## 一、所需固件文件

| 用途 | 文件名 |
| :--- | :--- |
| **1. 内存引导包**（放进 TFTP 目录，改名 `test.itb`） | `zwrt-zte-zx279133-skyworth_sk-d840l-initramfs.itb` |
| **2. 正式持久化包**（在内存版中刷入） | `zwrt-zte-zx279133-skyworth_sk-d840l-squashfs-sysupgrade.bin` |

> [!CAUTION]
> **特殊“夹层”分区结构（严禁套用其他机型偏移）！**
> 本机型保留原厂分区位置：`kernel` 位于 `0x00200000`（`22 MiB`），而 **`others`(`0x01800000`)、`wlan`(`0x01900000`)、`parameter tags`(`0x01d00000`) 三个关键校准/参数分区夹在 `0x01800000..0x02000000` 之间**，`ubi` 从 `0x02000000` 开始。
> 切勿套用 F7005MV3 / G7615AV5 / SK-D840N 的分区命令，否则会直接擦毁夹在中间的 `wlan` 与 `parameter tags`（区域码、MAC、SN、SISMAC 与 BOSA 光校准）。

---

## 二、硬件连接与网络准备

1. **TTL 串口**：`3.3V` USB-TTL（**严禁接 VCC**），`115200 8N1`，流控 None。实测只有串口日志有用（可看启动/panic），不能进 U-Boot 命令行。
2. **电脑静态 IP 与 TFTP**：网线直连光猫网口（任一口；PC 侧插的是千兆口），电脑静态 IP `192.168.1.10/24`，开 TFTP 服务端（UDP 69）。
3. **原厂 telnet**：`telnet 192.168.1.1 23`，`root / Pon521`（原厂 web 在 `http://192.168.1.1:8080`）。原厂 busybox 带 `mtd_debug`、`nandwrite`、`tftp`、`base64`，可直写 `/dev/mtd1`。

---

## 三、刷机步骤（已实机验证）

### 第 1 步：原厂系统内完整备份（进内存版之前！）

通过原厂 telnet 把整片 256 MiB（`/dev/mtd0` 或逐分区 `/dev/mtd1..13`）备份到电脑。原厂 `/proc/mtd`：`mtd0 whole 256M`、`mtd1 boot 2M@0`、`mtd2 parameter tags 3M@0x1d00000`、`mtd3 kernel0 6M@0x200000`、`mtd4 kernel1 6M@0x800000`、`mtd5 usercfg 10M@0xe00000`、`mtd6 others 1M@0x1800000`、`mtd7 wlan 4M@0x1900000`、`mtd8 rootfs0 46M@0x2000000`、`mtd9 rootfs1 46M@0x4e00000`、`mtd10 awifi 4M@0x7c00000`、`mtd11 framework0 16M@0x8000000`、`mtd12 framework1 16M@0x9000000`、`mtd13 apps 96M@0xa000000`。

> 备份必须包含 `mtd1`（u-boot + env）和 `mtd8/9/11/12/13`（rootfs/framework/apps）；只备份“只读分区”不够，因为内存版启动会把 `0x02000000..0x0a000000` 的原厂数据擦成 UBI。推荐直接 `mtd_debug read /dev/mtd0 0 0x10000000`（或 `dd` + `tftp -p`）存整片。

### 第 2 步：在原厂 Linux 里写最终版 U-Boot env

- **位置与格式**（已实机验证）：env 在 `mtd1`（boot 分区）偏移 `0x180000`，长度 `0x20000`（128 KiB）；前 4 字节为**小端 CRC32**，覆盖其后全部 `0x1FFFC` 字节（未用区填 `0x00`，注意不是 `0xFF`）；随后是 NUL 分隔的 `key=value\0` 字符串，末尾双 NUL 结束。
- 原厂 env 共 15 个变量：`baudrate bootargs bootcmd bootdelay ethact ethaddr ext_args fdtcontroladdr ipaddr mtdids mtdparts serverip stderr stdin stdout`（`bootcmd=zxboot`、`bootdelay=1`、`mtdids=nand0=spi-nand0`、原厂 14 分区 `mtdparts=...` 等）。**保留原厂 `bootargs/ethaddr/ipaddr/mtdids` 等不动**（`ethaddr` 与 `ipaddr=192.168.1.1` 是每机 MAC，必须沿用本机原值），只改/加下面 4 项：

```text
serverip=192.168.1.10
initrd_high=0x8f800000
mtdparts=mtdparts=spi-nand0:256m@0x0(whole),2m@0x0(u-boot),22m@0x200000(kernel),1m@0x1800000(others),4m@0x1900000(wlan),3m@0x1d00000(parameter tags),224m@0x2000000(ubi)
bootcmd=mtd read kernel 0x88000000; bootm 0x88000000#config-1; tftpboot 0x88000000 test.itb; bootm 0x88000000#config-1; zxboot
```

`bootcmd` 三级兜底的设计：
1. `mtd read kernel 0x88000000; bootm 0x88000000#config-1` —— 从闪存 `kernel` 分区（22 MiB）读并 `bootm`；
2. 若闪存里还不是 ZWRT FIT（首次是原厂 `5c 55 54 25` 签名内核，`bootm` 会立刻报错返回），则 `tftpboot 0x88000000 test.itb; bootm …` 进内存版（要 PC 的 TFTP 上有 `test.itb`）；
3. 都不行最后 `zxboot` 回退原厂内核（注意：换了新 `mtdparts` 后没有 `kernel0` 分区名，`zxboot` 会找不到内核；所以**首次重启前必须保证 TFTP 上 `test.itb` 可拉取**）。

生成 env blob（基于原厂 128 KiB env 备份，本机示例）：

```python
import zlib, struct
src = "mtd1-boot.bin"           # 原厂 mtd1 备份（env 位于 0x180000）
b = bytearray(open(src, "rb").read())
off, sz = 0x180000, 0x20000
env = b[off:off+sz]; i = 4; kv = []
while env[i] != 0:
    j = env.index(0, i); k = env[i:j].decode(); key, _, val = k.partition("=")
    kv.append([key, val]); i = j + 1
d = dict(kv)
d["serverip"] = "192.168.1.10"
d["initrd_high"] = "0x8f800000"
d["mtdparts"] = "mtdparts=spi-nand0:256m@0x0(whole),2m@0x0(u-boot),22m@0x200000(kernel),1m@0x1800000(others),4m@0x1900000(wlan),3m@0x1d00000(parameter tags),224m@0x2000000(ubi)"
d["bootcmd"] = "mtd read kernel 0x88000000; bootm 0x88000000#config-1; tftpboot 0x88000000 test.itb; bootm 0x88000000#config-1; zxboot"
out = bytearray()
for k, v in kv:
    if k == "initrd_high": continue
    out += (k + "=" + d[k]).encode() + b"\0"
out += ("initrd_high=" + d["initrd_high"]).encode() + b"\0"
data = bytes(out) + b"\0"
payload = data + b"\0" * (sz - 4 - len(data))
blob = struct.pack("<I", zlib.crc32(payload) & 0xffffffff) + payload
open("env_final.bin", "wb").write(blob)
```

把它放进 TFTP 目录（如 `env_final.bin`），在原厂 telnet 里写入并回读校验：

```sh
tftp -g -l /tmp/env_final.bin -r env_final.bin 192.168.1.10
md5sum /tmp/env_final.bin                    # 与 PC 上一致
mtd_debug erase /dev/mtd1 0x180000 0x20000
mtd_debug write /dev/mtd1 0x180000 0x20000 /tmp/env_final.bin
mtd_debug read  /dev/mtd1 0x180000 0x20000 /tmp/env_chk.bin
md5sum /tmp/env_chk.bin                      # 与 env_final.bin 一致即成功
```

> 说明：原厂 U-Boot 每次 `zxboot` 启动时会自己 `Saving Environment to NAND...`（重写 `0x180000..0x1e0000` 附近块），只要变量内容不变就无害；实测重写后 `bootcmd` 仍是我们写进去的那条。

### 第 3 步：TFTP 引导 ZWRT 内存版

1. 把 `zwrt-zte-zx279133-skyworth_sk-d840l-initramfs.itb` 复制到 TFTP 目录并改名 `test.itb`；
2. 光猫断电上电。串口会看到 U-Boot 先 `mtd read kernel`（读到原厂内核→`bootm` 报 `Wrong Image Format`），再 `TFTP from server 192.168.1.10 ... Filename 'test.itb'` → `bootm` 进 ZWRT initramfs；
3. 进去后 `ssh root@192.168.1.1`（免密），`cat /tmp/sysinfo/board_name` 应为 `skyworth,sk-d840l`，`ubus call system board` 的 `rootfs_type` 为 `initramfs`。

> ⚠ 这一步启动瞬间内核就会把 `mtd5` 的原厂 `rootfs0` 等区域当空闲 PEB 重写（见顶部警告 3），属于已确认行为。

### 第 4 步：sysupgrade 正式固件

```sh
# PC 侧
scp -O zwrt-zte-zx279133-skyworth_sk-d840l-squashfs-sysupgrade.bin root@192.168.1.1:/tmp/sysupgrade.bin
# 光猫内
sysupgrade -n /tmp/sysupgrade.bin
```

- 会打印 `upgrade: Commencing upgrade. Closing all shell sessions.` 和 `ubus call system sysupgrade ... (Connection failed)` —— **这是正常的**（升级进程切 stage2 断开了 ubus 连接），不是失败。串口能看到 stage2 建卷 `rootfs`（69 LEB）+ `rootfs_data`（955 LEB）并写 rootfs。
- 约 30 秒后自动重启。重启时 U-Boot 走 `mtd read kernel` → `bootm`（此时已经是 ZWRT FIT）直接进闪存系统，不再走 TFTP。

### 第 5 步：首次启动验证

```sh
ubus call system board            # rootfs_type: squashfs
mount | grep -E 'root|overlay'    # /dev/root on /rom (squashfs ro); /dev/ubi0_2 on /overlay (ubifs); overlayfs on /
cat /proc/mtd
uci set pon.main.enabled='1'; uci commit pon; /etc/init.d/zte-pond restart
zte-ponctl status
```

实测结果（2026-12-21，本机）：

| 项目 | 结果 |
| :--- | :--- |
| 内核 | `7.3.9`，cmdline `earlycon console=ttyAMA0,115200n8 rootfstype=squashfs ro rootwait`（`CONFIG_CMDLINE_FORCE=y`，U-Boot/原厂 `root=/dev/mtdblock8` 均被忽略） |
| 根文件系统 | `ubiblock0_1 (rootfs)` 由 265 补丁设为 ROOT_DEV → squashfs 挂 `/rom`；`ubi0_2 (rootfs_data)` UBIFS 挂 `/overlay`，overlayfs 根可写 |
| UBI 卷 | `plugin_ubifs`(724，原厂残留) / `rootfs`(69) / `rootfs_data`(955)；1792 PEB 无坏块，无 dmesg 错误 |
| 网口 | `lan3` 千兆插线 Link Up 1000M；`lan1` 绑定 `RTL8221B-VB-CG 2.5Gbps PHY`（MDIO1 addr 5） |
| PON | 启用后 `xgpon -> O1 stage=ready tx_laser=1`；光模块识别 `UX3361`，校准 `applied (src=GN28L95_datas/UX3361.ini)`，DDM 可读（无光纤时 LOS=1、RX/TX=-40 dBm） |
| 串口 | Linux 下 `ttyAMA0` 控制台正常 |

> 首次启动后光口默认不发光：`/etc/config/pon` 默认 `enabled='0'`，`npu-pon` 以 `disable_tx=1` 加载。测试光口前先 `uci set pon.main.enabled='1'; uci commit pon; /etc/init.d/zte-pond restart`。

---

## 四、DTS 分区布局与防变砖红线

| 分区名 | 起始偏移 | 大小 | 内存版（DTS 顺序） | 改完 `mtdparts` 后 | 属性与说明 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `u-boot` | `0x00000000` | `2 MiB` | `mtd0` | `mtd1` | **RO，严禁擦除**（env 在 `mtd0`/原厂 `mtd1` 的 `0x180000`） |
| `parameter tags` | `0x01d00000` | `3 MiB` | `mtd1` | `mtd5` | **RO，严禁擦除**（区域码 / MAC / SN / SISMAC） |
| `kernel` | `0x00200000` | `22 MiB` | `mtd2` | `mtd2` | 可写，裸 FIT `config-1`（原 `kernel0`+`kernel1`+`usercfg` 合并） |
| `others` | `0x01800000` | `1 MiB` | `mtd3` | `mtd3` | **RO，严禁擦除**（`UpModeInfo`、区域码等） |
| `wlan` | `0x01900000` | `4 MiB` | `mtd4` | `mtd4` | **RO，严禁擦除**（本机无射频，仍含 `GN28L95_datas/UX3361.ini` 光校准） |
| `ubi` | `0x02000000` | `224 MiB` | `mtd5` | `mtd6` | 可写，`linux,ubi`（`rootfs` + `rootfs_data`，覆盖原厂 `rootfs0/1`+`awifi`+`framework0/1`+`apps`） |
| `whole` | `0x00000000` | `256 MiB` | 不存在 | `mtd0` | `mtdparts` 首项（名字不带空格），仅用于整体访问 |

> 上表“内存版编号”是 `cat /proc/mtd` 实测值；`mtdparts` 里的名字 `whole` 故意不用带空格的 `whole flash`，避免解析歧义。

---

## 五、本机原厂实测真值（用于复核，勿外泄）

| 项目 | 值 |
| :--- | :--- |
| 原厂固件 | `SVN301187`，`U-Boot V1.0.1 20240529173313`，`Linux 4.19.136+ aarch64` |
| vid / 板号 | U-Boot 日志 `vid is [5]`；原厂内核 DTB 匹配 `vid: 5, name: TDY0A`（早期的 `vid=2 / TDY09` 是误读，以 U-Boot/内核实测为准）；`outerphy_desc_name = "phy_RTL8226"` |
| 内存 | 512 MiB @ `0x80000000`；DTS 保留 `secmon_reserved`（0x9ff70000，0.56 MiB），本机 cmdline 不含 `patch=9ff70000`，不用即无副作用 |
| 闪存 | 256 MiB SPI-NAND（Winbond `W25N02KV`，JEDEC `ef aa 22`，128 KiB 块 / 2 KiB 页）；原厂 `spi-max-frequency` 104 MHz，本 DTS 沿用 50 MHz |
| 原厂分区 | `boot 2M@0`、`kernel0 6M@0x200000`、`kernel1 6M@0x800000`、`usercfg 10M@0xe00000`、`others 1M@0x1800000`、`wlan 4M@0x1900000`、`parameter tags 3M@0x1d00000`、`rootfs0 46M@0x2000000`、`rootfs1 46M@0x4e00000`、`awifi 4M@0x7c00000`、`framework0 16M@0x8000000`、`framework1 16M@0x9000000`、`apps 96M@0xa000000`（后六个里只有 `apps` 本身是 UBI，卷名 `plugin_ubifs`） |
| 2.5G | `RTL8221B-VB-CG` C45 @ **MDIO1 PHY5**（实测 `driver [RTL8221B-VB-CG 2.5Gbps PHY]`，ID `001c:c849`），架构 A：`&nppt` 直连 → `lan1` |
| 1G | 内部 GE PHY `0xb..0xd` @ MDIO0 → `lan2..lan4`（PC 插普通千兆口实测 `lan3` 1000M/Full） |
| 光口 | 模块实测为 `UX3361`（原厂 `optical_info_vendor="GN28L97"` 只是标签）；`GN28L95_datas/UX3361.ini` 自动校准 applied；`opsd = gpio2.1` 高有效；原厂 DTB 无 `txp` 属性（DTS 不带 `txp-gpios`） |
| 按键 | `reset = gpio0.0`、`wps = gpio1.7`、`wlan = gpio1.6`（无射频，DTS 未绑定） |
| 面板灯 | `PWR gpio0.10`、`PON gpio3.15`、`LOS gpio0.9`、`NET gpio1.8`、`LAN1 = RTL8221B LED0`、`LAN2..4 gpio4.3..4.5`、USB/电话窗口等（10 个 LED 在 ZWRT 下全部注册成功） |
| 原厂服务 | web `192.168.1.1:8080`、telnet 23（root/Pon521）、22 dropbear、443、21 vsftpd；7547 关 |

---

## 六、已知差异与待实机确认项

1. **`opsd` 极性**：原厂 DTB 是 `gpio2.1` **高有效**，与 D849N-CU 低有效相反。
2. **`txp` 不带**：原厂 DTB 没有 `txp` 属性，`p2-2` 被 `pon_ben` 复用；驱动里 `txp` 是 optional，实测 PON 初始化与激光 `tx_laser=1` 正常。
3. **2.5G PHY 地址固定 5**（MDIO1），不要照抄 G7615AV5 的 `@1`；lan1 插线 2.5G 实测待补。
4. **无 Wi-Fi**：`&pcie0/1`、`&msi0/1`、`&woe` 全部 `disabled`，不预留原厂 32 MiB `woe-ddr`。
5. **LED 表**：`gpio4.1`（WLAN 窗）本外壳无射频不绑；`gpio0.13`→"USB"窗、`gpio2.3`→"电话"窗 映射尚未肉眼确认，可用 `echo 1 > /sys/class/leds/*/brightness` 逐试。
6. **闪存频率**：本 DTS 用 50 MHz（原厂 104 MHz），稳定后可改 `<104000000>` 提速。
7. **UBI 里残留原厂卷 `plugin_ubifs`**（724 LEB）：可 `ubirmvol /dev/ubi0 -N plugin_ubifs` 删除后扩容 `rootfs_data`（或后续 sysupgrade 时自动重排）。

---

## 七、光口校准备份（刷机前必看）

本机 `/usercfg`（原厂 `mtd5`，10 MiB）里存着光模块校准备份，**会被 `kernel` 槽合并擦掉**：

```
/usercfg/userconfig/GN28L95_datas_backup/UX3361.ini        25,199 B
/usercfg/userconfig/GN28L95_datas_backup/BOB_CHIP_SELECT   "current : 2"
/usercfg/userconfig/GN28L95_datas_backup/userconfig_md5sum.txt
```

`/wlan`（原厂 `mtd7`，4 MiB）里是主副本（`GN28L95_datas/UX3361.ini` + `wlan_md5sum.txt` + `age.txt`），两份 `UX3361.ini` MD5 均为 `4c9faf30f3726d53e348b21e915311a4`。ZWRT 下 `wlan` 分区只读保留，光校准即从此处自动加载。

| 分区 | 刷 ZWRT 后 | 校准数据 |
| :--- | :--- | :--- |
| `kernel` 22 MiB（含原 `usercfg`） | **整段被擦** | `GN28L95_datas_backup` 消失（PC 备份里有） |
| `wlan` 4 MiB | 不动（RO） | 主副本保留（实测 ZWRT 据此 applied） |
| `parameter tags` 3 MiB | 不动（RO） | MAC/SN/LOID 保留 |

建议单独整理一份离线光校准备份包（含 `wlan/`、`usercfg/`、`tagparam/` 解包 + `raw/` 三个分区镜像 + `MD5SUMS.txt`）妥善留存。

---

## 八、回退到原厂

> [!WARNING]
> 一旦启动过 ZWRT 内存版，`0x02000000..` 的原厂 `rootfs0/1`、`awifi`、`framework0/1`、`apps` 已被 `linux,ubi` 自动 attach 破坏（PEB 被重写为 UBI EC 头）；且写完新 env 后 U-Boot 里已没有 `kernel0` 分区名。**回退必须依赖刷机前的整片备份**，没备份无法回原厂。

有备份时的回退思路：
1. 通过 TFTP 启动 ZWRT 内存版（`test.itb` 在 TFTP 目录 + 现有 env 的 TFTP 回退段）；
2. 在内存版里 `ubidetach -m 5`，然后按原厂偏移把备份写回：`kernel` 区 `flash_erase /dev/mtd2 0 0` + 写回原厂 `kernel0/kernel1/usercfg`（`0x200000`/`0x800000`/`0xe00000`）；`mtd5` 整片 224 MiB 写回原厂 `rootfs0..apps`；
3. 原厂 `boot` 分区（ZWRT 的 `mtd0` 只读，写不了）里的 env 需通过带可写 DTS 的 initramfs 或 uboot 备份镜像写回；最省事的做法是整片 `mtd0-whole-256MB.bin` 全量回写后按原厂布局复原 env `mtdparts`。
