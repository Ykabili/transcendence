import { Controller, UseGuards, Get, Param, ParseIntPipe, Patch, Body, Post, Delete, HttpCode, HttpStatus } from '@nestjs/common';
import { AdminService } from './admin.service.js';
import { AuthGuard } from '../auth/auth.guard.js';
import { AdminGuard } from '../auth/admin.guard.js';
import { Query } from '@nestjs/common';
import { AdminUsersDto } from './dto/admin-users.dto.js';
import { UpdateUserStatusDto } from './dto/update-user-status.dto.js';
import { AdminParagraphsDto } from './dto/admin-paragraphs.dto.js';
import { CreateParagraphDto } from './dto/create-paragraph.dto.js';
import { UpdateParagraphDto } from './dto/update-paragraph.dto.js';

@Controller('admin')
@UseGuards(AuthGuard, AdminGuard)
export class AdminController {
    constructor(
        private readonly adminService: AdminService,
    ) { }

    @Get('stats')
    async getStats() {
        return this.adminService.getStats();
    }

    @Get('users')
    async getUsers(@Query() dto: AdminUsersDto) {
        return this.adminService.getUsers(dto);
    }

    @Get('users/:userId')
    async getUserDetails(
        @Param('userId', ParseIntPipe) userId: number,
    ) {
        return this.adminService.getUserDetails(userId);
    }

    @Patch('users/:userId/status')
    async updateUserStatus(
        @Param('userId', ParseIntPipe) userId: number,
        @Body() dto: UpdateUserStatusDto,
    ) {
        return this.adminService.updateUserStatus(
            userId,
            dto,
        );
    }

    @Get('paragraphs')
    async getParagraphs(@Query() dto: AdminParagraphsDto) {
        return this.adminService.getParagraphs(dto);
    }

    @Post('paragraphs')
    async createParagraph(
        @Body() dto: CreateParagraphDto,
    ) {
        return this.adminService.createParagraph(dto);
    }

    @Patch('paragraphs/:paragraphId')
    async updateParagraph(
        @Param('paragraphId', ParseIntPipe)
        paragraphId: number,
        @Body() dto: UpdateParagraphDto,
    ) {
        return this.adminService.updateParagraph(
            paragraphId,
            dto,
        );
    }

    @Delete('paragraphs/:paragraphId')
    @HttpCode(HttpStatus.NO_CONTENT)
    async deleteParagraph(
        @Param('paragraphId', ParseIntPipe)
        paragraphId: number,
    ): Promise<void> {
        await this.adminService.deleteParagraph(paragraphId);
    }
}