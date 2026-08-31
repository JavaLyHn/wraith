package com.lyhn.wraith.tool;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.*;

class SearchReadHandoffTest {
    private static final ObjectMapper JSON = new ObjectMapper();

    @Test
    void suggestedReadOpensTheMatchWithoutRebuildingThePath(@TempDir Path root) throws Exception {
        String relative = "src/查询 结果/Example.java";
        Path file = root.resolve(relative);
        Files.createDirectories(file.getParent());
        Files.writeString(file, "// preamble\n".repeat(56) + "class TargetForLookup {}\n");
        ToolRegistry tools = new ToolRegistry();
        tools.setProjectPath(root.toString());

        String result = tools.executeTool("grep_code", JSON.writeValueAsString(
                Map.of("pattern", "TargetForLookup", "glob", "**/*.java")));
        String args = result.lines().filter(line -> line.startsWith("- read_file "))
                .findFirst().orElseThrow(() -> new AssertionError(result))
                .substring("- read_file ".length());
        assertEquals(relative, JSON.readTree(args).path("path").asText(), result);
        String nearby = tools.executeTool("read_file", args);
        assertTrue(nearby.contains("57 | class TargetForLookup {}"), nearby);
        assertFalse(nearby.contains("    1 |"), nearby);
    }
}
