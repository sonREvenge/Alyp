#include <windows.h>
#include <shellapi.h>
#include <string>
#include <vector>

class Handle {
    HANDLE value;
public:
    explicit Handle(HANDLE handle) : value(handle) {}
    Handle(const Handle&) = delete;
    Handle& operator=(const Handle&) = delete;
    ~Handle() { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); }
    HANDLE get() const { return value; }
};

class ProcessAttributes {
    std::vector<unsigned char> storage;
    LPPROC_THREAD_ATTRIBUTE_LIST list = nullptr;
public:
    ProcessAttributes() {
        SIZE_T bytes = 0;
        InitializeProcThreadAttributeList(nullptr, 1, 0, &bytes);
        if (!bytes) return;
        storage.resize(bytes);
        auto attributes = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage.data());
        if (InitializeProcThreadAttributeList(attributes, 1, 0, &bytes))
            list = attributes;
    }
    ProcessAttributes(const ProcessAttributes&) = delete;
    ProcessAttributes& operator=(const ProcessAttributes&) = delete;
    ~ProcessAttributes() { if (list) DeleteProcThreadAttributeList(list); }
    LPPROC_THREAD_ATTRIBUTE_LIST get() const { return list; }
};

int WINAPI wWinMain(HINSTANCE, HINSTANCE, PWSTR, int) {
    int count = 0;
    auto args = CommandLineToArgvW(GetCommandLineW(), &count);
    if (!args) return 1;
    const std::wstring first = count > 1 ? args[1] : L"";
    LocalFree(args);
    const bool desktop = first.empty() || first == L"desktop" ||
        first.rfind(L"--inspect", 0) == 0 || first.rfind(L"--remote-debugging-", 0) == 0;
    const bool service = first == L"desktop-service";

    std::wstring module(32768, L'\0');
    const DWORD length = GetModuleFileNameW(nullptr, module.data(), static_cast<DWORD>(module.size()));
    if (!length || length >= module.size()) return 1;
    module.resize(length);
    const std::wstring target = module.substr(0, module.find_last_of(L"\\/") + 1) +
        (desktop ? L"alyp-ui.exe" : L"alyp-engine.exe");

    if (desktop) SetEnvironmentVariableW(L"ELECTRON_RUN_AS_NODE", nullptr);
    else if (!service && !GetStdHandle(STD_OUTPUT_HANDLE)) AttachConsole(ATTACH_PARENT_PROCESS);

    Handle job(CreateJobObjectW(nullptr, nullptr));
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (!job.get() || !SetInformationJobObject(job.get(), JobObjectExtendedLimitInformation,
                                               &limits, sizeof(limits))) return 1;

    HANDLE childJob = job.get();
    ProcessAttributes attributes;
    if (!attributes.get() ||
        !UpdateProcThreadAttribute(attributes.get(), 0, PROC_THREAD_ATTRIBUTE_JOB_LIST,
                                   &childJob, sizeof(childJob), nullptr, nullptr)) return 1;

    STARTUPINFOEXW startup{};
    startup.lpAttributeList = attributes.get();
    auto& info = startup.StartupInfo;
    info.cb = sizeof(startup);
    info.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
    info.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
    info.hStdError = GetStdHandle(STD_ERROR_HANDLE);
    if (info.hStdOutput && info.hStdOutput != INVALID_HANDLE_VALUE)
        info.dwFlags |= STARTF_USESTDHANDLES;
    PROCESS_INFORMATION child{};
    const wchar_t* tail = GetCommandLineW();
    bool quoted = false;
    while (*tail && (quoted || (*tail != L' ' && *tail != L'\t'))) {
        if (*tail == L'"') quoted = !quoted;
        ++tail;
    }
    std::wstring command = L"\"" + target + L"\"" + tail;
    const bool no_console = service || (!desktop && !GetConsoleWindow());
    const DWORD flags = EXTENDED_STARTUPINFO_PRESENT | (no_console ? CREATE_NO_WINDOW : 0);
    if (!CreateProcessW(target.c_str(), command.data(), nullptr, nullptr, TRUE, flags,
                        nullptr, nullptr, &info, &child)) {
        if (desktop) MessageBoxW(nullptr, L"Extract the entire Alyp folder before launching.", L"Alyp", MB_ICONERROR);
        return 1;
    }
    Handle process(child.hProcess);
    Handle thread(child.hThread);
    if (WaitForSingleObject(process.get(), INFINITE) != WAIT_OBJECT_0) return 1;
    DWORD result = 1;
    GetExitCodeProcess(process.get(), &result);
    return static_cast<int>(result);
}
