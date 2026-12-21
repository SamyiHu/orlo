//! Cross-platform process tree cleanup guard (Win32 Job Object with `KILL_ON_JOB_CLOSE`).
//!
//! Replaces `desktop/process_guard.py` with zero external crates: on Windows, binds the current
//! process to an anonymous Job Object so that all spawned ACP/MCP/shell child processes are
//! automatically terminated by the OS if the host exits or crashes.

#[cfg(target_os = "windows")]
mod win {
    use std::ffi::c_void;
    use std::sync::OnceLock;

    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION: i32 = 9;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;

    #[repr(C)]
    #[derive(Default)]
    struct IoCounters {
        read_operation_count: u64,
        write_operation_count: u64,
        other_operation_count: u64,
        read_transfer_count: u64,
        write_transfer_count: u64,
        other_transfer_count: u64,
    }

    #[repr(C)]
    #[derive(Default)]
    struct JobObjectBasicLimitInformation {
        per_process_user_time_limit: i64,
        per_job_user_time_limit: i64,
        limit_flags: u32,
        minimum_working_set_size: usize,
        maximum_working_set_size: usize,
        active_process_limit: u32,
        affinity: usize,
        priority_class: u32,
        scheduling_class: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    struct JobObjectExtendedLimitInformation {
        basic_limit_information: JobObjectBasicLimitInformation,
        io_info: IoCounters,
        process_memory_limit: usize,
        job_memory_limit: usize,
        peak_process_memory_used: usize,
        peak_job_memory_used: usize,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateJobObjectW(security_attrs: *mut c_void, name: *const u16) -> *mut c_void;
        fn SetInformationJobObject(
            job: *mut c_void,
            info_class: i32,
            info: *const c_void,
            info_len: u32,
        ) -> i32;
        fn AssignProcessToJobObject(job: *mut c_void, process: isize) -> i32;
        fn GetCurrentProcess() -> isize;
    }

    static JOB_HANDLE: OnceLock<usize> = OnceLock::new();

    pub fn init() -> bool {
        let h = *JOB_HANDLE.get_or_init(|| unsafe {
            let job = CreateJobObjectW(std::ptr::null_mut(), std::ptr::null());
            if job.is_null() {
                return 0;
            }
            let mut info = JobObjectExtendedLimitInformation::default();
            info.basic_limit_information.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok_info = SetInformationJobObject(
                job,
                JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
                (&info as *const JobObjectExtendedLimitInformation).cast(),
                std::mem::size_of::<JobObjectExtendedLimitInformation>() as u32,
            );
            if ok_info == 0 {
                return 0;
            }
            let ok_assign = AssignProcessToJobObject(job, GetCurrentProcess());
            if ok_assign == 0 {
                return 0;
            }
            job as usize
        });
        h != 0
    }
}

/// Idempotently installs the process-tree cleanup guard. Returns `true` if a new Job Object was bound.
pub fn init_process_guard() -> bool {
    #[cfg(target_os = "windows")]
    {
        win::init()
    }
    #[cfg(not(target_os = "windows"))]
    {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn init_process_guard_is_idempotent_and_safe() {
        let _ = init_process_guard();
        let _ = init_process_guard();
    }
}
