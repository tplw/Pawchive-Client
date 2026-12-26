use jni::{
    objects::{JClass, JDoubleArray, JObject, JValue},
    JavaVM,
};

fn with_player<T>(action: impl FnOnce(&mut jni::JNIEnv<'_>, JClass<'_>) -> Option<T>) -> Option<T> {
    let context = ndk_context::android_context();
    // SAFETY: Android owns the VM and the global application context.
    let vm = unsafe { JavaVM::from_raw(context.vm().cast()) }.ok()?;
    let context = unsafe { JObject::from_raw(context.context().cast()) };
    let mut env = vm.attach_current_thread().ok()?;
    let loader = env
        .call_method(&context, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])
        .ok()?
        .l()
        .ok()?;
    let name = env.new_string("pw.pawchive.client.NativePlayback").ok()?;
    let class = JClass::from(
        env.call_method(
            loader,
            "loadClass",
            "(Ljava/lang/String;)Ljava/lang/Class;",
            &[JValue::Object(&name)],
        )
        .ok()?
        .l()
        .ok()?,
    );
    action(&mut env, class)
}

pub(super) async fn tracks(id: u64, kind: i32, index: i32) -> Option<Vec<super::PlayerTrack>> {
    tokio::task::spawn_blocking(move || {
        with_player(|env, class| {
            let data = env
                .call_static_method(
                    class,
                    "tracks",
                    "(JII)Ljava/lang/String;",
                    &[
                        JValue::Long(id as i64),
                        JValue::Int(kind),
                        JValue::Int(index),
                    ],
                )
                .ok()?
                .l()
                .ok()?;
            if data.is_null() {
                return None;
            }
            let json: String = env
                .get_string(&jni::objects::JString::from(data))
                .ok()?
                .into();
            serde_json::from_str(&json).ok()
        })
    })
    .await
    .ok()
    .flatten()
}

fn call(id: u64, source: &str, args: [f64; 9]) -> Option<[f64; 7]> {
    with_player(|env, class| {
        let url = env.new_string(source).ok()?;
        let params = env.new_double_array(9).ok()?;
        env.set_double_array_region(&params, 0, &args).ok()?;
        let output = env
            .call_static_method(
                class,
                "update",
                "(JLjava/lang/String;[D)[D",
                &[
                    JValue::Long(id as i64),
                    JValue::Object(&url),
                    JValue::Object(&params),
                ],
            )
            .ok()?
            .l()
            .ok()?;
        let mut result = [0.; 7];
        env.get_double_array_region(JDoubleArray::from(output), 0, &mut result)
            .ok()?;
        Some(result)
    })
}

pub(super) async fn update(id: u64, source: Option<String>, args: [f64; 9]) -> Option<[f64; 7]> {
    tokio::task::spawn_blocking(move || call(id, source.as_deref().unwrap_or(""), args))
        .await
        .ok()
        .flatten()
}
pub(super) fn stop(id: u64) {
    tauri::async_runtime::spawn_blocking(move || call(id, "stop", [0.; 9]));
}

pub(super) async fn preview(id: u64) -> Option<String> {
    tokio::task::spawn_blocking(move || {
        with_player(|env, class| {
            let data = env
                .call_static_method(
                    class,
                    "preview",
                    "(J)Ljava/lang/String;",
                    &[JValue::Long(id as i64)],
                )
                .ok()?
                .l()
                .ok()?;
            if data.is_null() {
                return None;
            }
            let result: String = env
                .get_string(&jni::objects::JString::from(data))
                .ok()?
                .into();
            Some(result)
        })
    })
    .await
    .ok()
    .flatten()
}
