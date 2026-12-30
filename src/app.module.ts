import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { ConfigModule } from '@nestjs/config';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { RedisService } from './common/services/redis.service';
import { RedisThrottlerStorage } from './common/services/redis-throttler.storage';
import { CommonModule } from './common/common.module';
import { JwtAuthGuard } from './common/guards/jwt-auth.guard';
import { PermissionsGuard } from './common/guards/permissions.guard';
import { BranchAccessGuard } from './common/guards/branch-access.guard';
import { TripScopeGuard } from './common/guards/trip-scope.guard';
import { PrismaExceptionFilter } from './common/filters/prisma-exception.filter';
import { AuditInterceptor } from './common/interceptors/audit.interceptor';
import { validateEnv } from './config/env.validation';
import { AuthModule } from './modules/auth/auth.module';
import { TripsModule } from './modules/trips/trips.module';
import { BookingsModule } from './modules/bookings/bookings.module';
import { TicketsModule } from './modules/tickets/tickets.module';
import { TripStatusModule } from './modules/trip-status/trip-status.module';
import { OperationsModule } from './modules/operations/operations.module';
import { UrgentBroadcastsModule } from './modules/urgent-broadcasts/urgent-broadcasts.module';
import { UsersModule } from './modules/users/users.module';
import { BusesModule } from './modules/buses/buses.module';
import { PackagesModule } from './modules/packages/packages.module';
import { ServicesModule } from './modules/services/services.module';
import { CouponsModule } from './modules/coupons/coupons.module';
import { OffersModule } from './modules/offers/offers.module';
import { BannersModule } from './modules/banners/banners.module';
import { SettingsModule } from './modules/settings/settings.module';
import { SystemResetModule } from './modules/system-reset/system-reset.module';
import { DashboardModule } from './modules/dashboard/dashboard.module';
import { ManifestsModule } from './modules/manifests/manifests.module';
import { HotelsModule } from './modules/hotels/hotels.module';
import { RoomCardsModule } from './modules/room-cards/room-cards.module';
import { VoucherTemplatesModule } from './modules/voucher-templates/voucher-templates.module';
import { PrintTemplatesModule } from './modules/print-templates/print-templates.module';
import { SidebarLayoutModule } from './modules/sidebar-layout/sidebar-layout.module';
import { TrackingModule } from './modules/tracking/tracking.module';
import { LoyaltyModule } from './modules/loyalty/loyalty.module';
import { VouchersModule } from './modules/vouchers/vouchers.module';
import { FinanceVouchersModule } from './modules/finance-vouchers/finance-vouchers.module';
import { BusChartersModule } from './modules/bus-charters/bus-charters.module';
import { SupplierRequestsModule } from './modules/supplier-requests/supplier-requests.module';
import { LetterTemplatesModule } from './modules/supplier-requests/letter-templates.module';
import { StatementDocsModule } from './modules/statement-docs/statement-docs.module';
import { RanksModule } from './modules/ranks/ranks.module';
import { PanelUsersModule } from './modules/panel-users/panel-users.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { CashModule } from './modules/cash/cash.module';
import { BranchesModule } from './modules/branches/branches.module';
import { InvoicesModule } from './modules/invoices/invoices.module';
import { PaymentsModule } from './modules/payments/payments.module';
import { CustomerHoldsModule } from './modules/customer-holds/customer-holds.module';
import { TripReportsModule } from './modules/trip-reports/trip-reports.module';
import { TripRoadLogModule } from './modules/trip-road-log/trip-road-log.module';
import { CrewReadinessModule } from './modules/crew-readiness/crew-readiness.module';
import { RadioModule } from './modules/radio/radio.module';
import { MarketersModule } from './modules/marketers/marketers.module';
import { ReportsModule } from './modules/reports/reports.module';
import { MessagingModule } from './modules/messaging/messaging.module';
import { ChatModule } from './modules/chat/chat.module';
import { RealtimeModule } from './modules/realtime/realtime.module';
import { SupervisorsModule } from './modules/supervisors/supervisors.module';
import { CrewRequestsModule } from './modules/crew-requests/crew-requests.module';
import { HrModule } from './modules/hr/hr.module';
import { UncollectedModule } from './modules/uncollected/uncollected.module';
import { MoneyTraceModule } from './modules/money-trace/money-trace.module';
import { ComplaintsModule } from './modules/complaints/complaints.module';
import { TripChatModule } from './modules/trip-chat/trip-chat.module';
import { TablePreferencesModule } from './modules/table-preferences/table-preferences.module';
import { MonitoringModule } from './modules/monitoring/monitoring.module';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';
import { WaitlistModule } from './modules/waitlist/waitlist.module';
import { TripFollowupModule } from './modules/trip-followup/trip-followup.module';
import { ClosingsModule } from './modules/closings/closings.module';
import { BulkModule } from './modules/bulk/bulk.module';
import { StaysModule } from './modules/stays/stays.module';
import { WebsiteModule } from './modules/website/website.module';
import { CitiesModule } from './modules/cities/cities.module';
import { IntercityModule } from './modules/intercity/intercity.module';
import { AppUpdatesModule } from './modules/app-updates/app-updates.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, validate: validateEnv }),
    // Counted in Redis when it is configured, so running more instances does not multiply the allowance.
    ThrottlerModule.forRootAsync({
      inject: [RedisService],
      useFactory: (redis: RedisService) => ({
        throttlers: [{ ttl: 60_000, limit: 120 }],
        skipIf: () => process.env.THROTTLE_DISABLED === 'true',
        storage: new RedisThrottlerStorage(redis),
      }),
    }),
    CommonModule,
    AuthModule,
    TripsModule,
    BookingsModule,
    TicketsModule,
    TripStatusModule,
    OperationsModule,
    UrgentBroadcastsModule,
    UsersModule,
    BusesModule,
    PackagesModule,
    ServicesModule,
    CouponsModule,
    OffersModule,
    BannersModule,
    SettingsModule,
    SystemResetModule,
    DashboardModule,
    ManifestsModule,
    HotelsModule,
    RoomCardsModule,
    VoucherTemplatesModule,
    PrintTemplatesModule,
    SidebarLayoutModule,
    TrackingModule,
    LoyaltyModule,
    VouchersModule,
    FinanceVouchersModule,
    BusChartersModule,
    SupplierRequestsModule,
    LetterTemplatesModule,
    StatementDocsModule,
    RanksModule,
    PanelUsersModule,
    NotificationsModule,
    CashModule,
    BranchesModule,
    InvoicesModule,
    PaymentsModule,
    CustomerHoldsModule,
    TripReportsModule,
    TripRoadLogModule,
    CrewReadinessModule,
    RadioModule,
    MarketersModule,
    ReportsModule,
    MessagingModule,
    ChatModule,
    RealtimeModule,
    SupervisorsModule,
    CrewRequestsModule,
    HrModule,
    UncollectedModule,
    MoneyTraceModule,
    ComplaintsModule,
    TripChatModule,
    TablePreferencesModule,
    MonitoringModule,
    WaitlistModule,
    TripFollowupModule,
    ClosingsModule,
    BulkModule,
    StaysModule,
    WebsiteModule,
    CitiesModule,
    IntercityModule,
    AppUpdatesModule,
  ],
  providers: [
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: PermissionsGuard },
    { provide: APP_GUARD, useClass: BranchAccessGuard },
    { provide: APP_GUARD, useClass: TripScopeGuard },
    { provide: APP_INTERCEPTOR, useClass: AuditInterceptor },
    // The catch-all comes first so Nest tries the database filter before it; it also hands database errors on to it.
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
    { provide: APP_FILTER, useClass: PrismaExceptionFilter },
  ],
})
export class AppModule {}
