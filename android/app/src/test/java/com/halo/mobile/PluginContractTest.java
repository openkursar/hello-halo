package com.halo.mobile;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;

import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import org.junit.Test;

public class PluginContractTest {
    @Test
    public void foregroundServiceExposesStartAndStop() throws NoSuchMethodException {
        assertBridge(ForegroundServicePlugin.class, "ForegroundService", "start", "stop");
    }

    @Test
    public void safeAreaExposesInsets() throws NoSuchMethodException {
        assertBridge(SafeAreaPlugin.class, "SafeArea", "getInsets");
    }

    private static void assertBridge(Class<? extends Plugin> plugin, String name, String... methods)
            throws NoSuchMethodException {
        CapacitorPlugin registration = plugin.getAnnotation(CapacitorPlugin.class);
        assertNotNull(name, registration);
        assertEquals(name, registration.name());
        for (String method : methods) {
            PluginMethod exposed = plugin.getMethod(method, PluginCall.class).getAnnotation(PluginMethod.class);
            assertNotNull(method, exposed);
            assertEquals(method, PluginMethod.RETURN_PROMISE, exposed.returnType());
        }
    }
}
