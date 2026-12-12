package relay

import (
	"encoding/json"
	"net/http"
	"strings"
)

// i18n for the pages the relay authors itself (device manage page, pairing
// and offline gates). The mirrored app UI ships its own 7-language bundles —
// this table only covers relay-authored chrome. Language is picked from the
// request's Accept-Language (zh* -> Chinese, everything else English).
//
// In templates, a string appears as __T_<key>__; replaceTokens swaps it for
// the chosen language. The JS side receives the whole table as an object so
// runtime strings (status labels, error toasts) localize too.

var relayUIStrings = map[string]map[string]string{
	"en": {
		"lang":              "en",
		"offline_title":     "Halo Offline",
		"offline_h1":        "Your Halo desktop is offline",
		"offline_p":         "Make sure the computer is on, Halo is running, and Remote Access with the relay is enabled in Settings.",
		"pair_title":        "Pair your Halo",
		"pair_h1":           "Pair your Halo",
		"pair_p":            "Enter the 6-digit pairing code shown on the desktop",
		"pair_code_ph":      "Pairing code",
		"pair_go":           "Pair",
		"my_devices":        "My Devices",
		"pick_hint":         "Pick a device to connect",
		"no_devices":        "No devices yet",
		"no_devices_d":      "Pair from the Halo client on another computer to add one",
		"add_device":        "Add Device",
		"add_a_device":      "Add a device",
		"add_hint":          "Enter the pairing code shown on that computer's Halo client",
		"cancel":            "Cancel",
		"remove_title":      "Remove this device?",
		"remove_p":          "You will need a new pairing code to connect it again.",
		"remove":            "Remove",
		"remove_aria":       "Remove device",
		"online":            "Online",
		"offline":           "Offline",
		"current":           "Current",
		"halo_desktop":      "Halo Desktop",
		"switch_fail":       "Failed to switch device",
		"load_fail":         "Failed to load devices",
		"invalid_code":      "Invalid or expired pairing code",
		"pair_fail":         "Pairing is temporarily unavailable. Please try again later.",
		"capacity":          "The service is at capacity. Please contact your administrator.",
		"unavailable_title": "Halo temporarily unavailable",
		"unavailable_h1":    "Unable to load the desktop interface",
		"unavailable_p":     "Please try again later.",
		"remove_fail":       "Failed to remove device",
		"device_changed":    "Device binding changed. Check the updated list before removing a device.",
		"back_devices":      "Back to devices",
	},
	"zh": {
		"lang":              "zh-CN",
		"offline_title":     "Halo 离线",
		"offline_h1":        "你的 Halo 桌面端不在线",
		"offline_p":         "请确认电脑已开机、Halo 正在运行，且设置中已开启中继远程访问。",
		"pair_title":        "配对你的 Halo",
		"pair_h1":           "配对你的 Halo",
		"pair_p":            "输入桌面端显示的 6 位配对码",
		"pair_code_ph":      "配对码",
		"pair_go":           "配对",
		"my_devices":        "我的设备",
		"pick_hint":         "选择要连接的设备",
		"no_devices":        "还没有设备",
		"no_devices_d":      "在另一台电脑的 Halo 客户端发起配对即可添加设备",
		"add_device":        "添加设备",
		"add_a_device":      "添加设备",
		"add_hint":          "输入那台电脑 Halo 客户端上显示的配对码",
		"cancel":            "取消",
		"remove_title":      "移除这台设备？",
		"remove_p":          "移除后需要新的配对码才能重新连接。",
		"remove":            "移除",
		"remove_aria":       "移除设备",
		"online":            "在线",
		"offline":           "离线",
		"current":           "当前",
		"halo_desktop":      "Halo 桌面端",
		"switch_fail":       "切换设备失败",
		"load_fail":         "设备列表加载失败",
		"invalid_code":      "配对码无效或已过期",
		"pair_fail":         "服务暂时无法完成配对，请稍后重试。",
		"capacity":          "服务容量已满，请联系管理员。",
		"unavailable_title": "Halo 暂时不可用",
		"unavailable_h1":    "暂时无法加载设备界面",
		"unavailable_p":     "请稍后重试。",
		"remove_fail":       "移除设备失败",
		"device_changed":    "设备绑定已变化，请核对最新列表后再移除。",
		"back_devices":      "返回设备页",
	},
}

// pageLang picks the relay-authored pages' language for this request: any
// zh* tag in Accept-Language selects Chinese; default is English.
func pageLang(r *http.Request) string {
	for _, part := range strings.Split(r.Header.Get("Accept-Language"), ",") {
		tag := strings.TrimSpace(strings.SplitN(part, ";", 2)[0])
		if strings.HasPrefix(tag, "zh") {
			return "zh"
		}
		if tag == "" {
			break
		}
	}
	return "en"
}

// relayUIJSON renders the whole table for one language as a JS object
// literal — the manage page's runtime strings read from it (var T = ...).
func relayUIJSON(lang string) string {
	b, err := json.Marshal(relayUIStrings[lang])
	if err != nil || len(b) == 0 {
		b = []byte("{}")
	}
	return string(b)
}

// replaceTokens swaps every __T_<key>__ in body for the chosen language.
// Unknown tokens are left as-is so a stale template fails visibly in tests
// instead of silently dropping text.
func replaceTokens(body []byte, lang string) []byte {
	dict, ok := relayUIStrings[lang]
	if !ok {
		dict = relayUIStrings["en"]
	}
	pairs := make([]string, 0, len(dict)*2)
	for k, v := range dict {
		pairs = append(pairs, "__T_"+k+"__", v)
	}
	return []byte(strings.NewReplacer(pairs...).Replace(string(body)))
}
