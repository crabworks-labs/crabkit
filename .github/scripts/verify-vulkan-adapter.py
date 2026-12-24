import ctypes
import struct
import sys


class ApplicationInfo(ctypes.Structure):
    _fields_ = [
        ("sType", ctypes.c_uint32),
        ("pNext", ctypes.c_void_p),
        ("pApplicationName", ctypes.c_char_p),
        ("applicationVersion", ctypes.c_uint32),
        ("pEngineName", ctypes.c_char_p),
        ("engineVersion", ctypes.c_uint32),
        ("apiVersion", ctypes.c_uint32),
    ]


class InstanceCreateInfo(ctypes.Structure):
    _fields_ = [
        ("sType", ctypes.c_uint32),
        ("pNext", ctypes.c_void_p),
        ("flags", ctypes.c_uint32),
        ("pApplicationInfo", ctypes.POINTER(ApplicationInfo)),
        ("enabledLayerCount", ctypes.c_uint32),
        ("ppEnabledLayerNames", ctypes.c_void_p),
        ("enabledExtensionCount", ctypes.c_uint32),
        ("ppEnabledExtensionNames", ctypes.c_void_p),
    ]


def main():
    try:
        vk = ctypes.WinDLL("vulkan-1.dll")
    except OSError as error:
        print(f"Vulkan loader unavailable: {error}", file=sys.stderr)
        return 1
    app = ApplicationInfo(sType=0, apiVersion=(1 << 22) | (3 << 12))
    create = InstanceCreateInfo(sType=1, pApplicationInfo=ctypes.pointer(app))
    instance = ctypes.c_void_p()
    vk.vkCreateInstance.argtypes = [ctypes.POINTER(InstanceCreateInfo), ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)]
    vk.vkCreateInstance.restype = ctypes.c_int32
    result = vk.vkCreateInstance(ctypes.byref(create), None, ctypes.byref(instance))
    if result != 0:
        print(f"vkCreateInstance failed: {result}", file=sys.stderr)
        return 1
    try:
        vk.vkEnumeratePhysicalDevices.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_uint32), ctypes.POINTER(ctypes.c_void_p)]
        vk.vkEnumeratePhysicalDevices.restype = ctypes.c_int32
        count = ctypes.c_uint32()
        result = vk.vkEnumeratePhysicalDevices(instance, ctypes.byref(count), None)
        if result != 0 or count.value == 0:
            print(f"No Vulkan physical devices: result={result} count={count.value}", file=sys.stderr)
            return 1
        devices = (ctypes.c_void_p * count.value)()
        result = vk.vkEnumeratePhysicalDevices(instance, ctypes.byref(count), devices)
        if result != 0:
            print(f"vkEnumeratePhysicalDevices failed: {result}", file=sys.stderr)
            return 1
        vk.vkGetPhysicalDeviceProperties.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
        for index, device in enumerate(devices):
            properties = ctypes.create_string_buffer(2048)
            vk.vkGetPhysicalDeviceProperties(device, properties)
            api_version = struct.unpack_from("<I", properties.raw, 0)[0]
            name = properties.raw[20:276].split(b"\0", 1)[0].decode("utf-8", "replace")
            print(f"Vulkan device {index}: {name} (apiVersion={api_version})")
        return 0
    finally:
        vk.vkDestroyInstance.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
        vk.vkDestroyInstance(instance, None)


if __name__ == "__main__":
    sys.exit(main())
